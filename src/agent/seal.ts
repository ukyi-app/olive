// 대리가 스스로 거는 seccomp 필터. 역할 프로그램이 실행이 끝난 뒤에도 남길 수 있는 자리를 여는 호출을 거절한다: 다음 실행이나 같은 파드의
// 다른 컨테이너가 읽을 수 있다. 자식은 필터를 물려받고 벗지 못한다. 대리 자신도 이 호출을 쓰지 않는다.
//
// 함정:
// - 권한 없이 걸 수 있는 것은 새 권한 금지(no_new_privs)가 켜진 컨테이너에서만이다. 꺼져 있으면 커널이 거절하고 대리는 뜨지 않는다.
// - 이미 도는 스레드(Bun의 GC·JIT·입출력)에도 걸어야 한다(TSYNC). 부른 스레드에만 걸면 다른 스레드가 띄운 자식은 필터 없이 돈다.
// - 컨테이너 런타임의 필터가 이미 있어 "필터 모드인가"로는 이 필터가 걸렸는지 알 수 없다. 스레드마다 필터 수가 늘었는지 본다.
// - 인자는 아래 32비트만 견준다. 여기서 보는 인자는 커널이 모두 32비트 정수로 읽는다.
// - Bun이나 역할 프로그램의 새 판이 막은 호출을 쓰면 EPERM을 받는다. 판을 올리면 다시 잰다(README "판을 올리면 필터를 다시 잰다").
import { dlopen, FFIType, ptr } from "bun:ffi";
import { readdirSync, readFileSync } from "node:fs";

// x86_64의 호출 번호(커널 arch/x86/entry/syscalls/syscall_64.tbl). 인자와 상관없이 거절한다.
const REFUSED: Readonly<Record<string, number>> = {
  // SysV IPC. 만든 것은 프로세스가 끝나도 파드의 IPC 공간에 남는다.
  shmget: 29, shmat: 30, shmctl: 31, shmdt: 67,
  semget: 64, semop: 65, semctl: 66, semtimedop: 220,
  msgget: 68, msgsnd: 69, msgrcv: 70, msgctl: 71,
  // POSIX 메시지 큐. /dev/mqueue를 덮어도 이 호출은 IPC 공간에 바로 닿는다. 거꾸로 그 폴더에 파일을 만드는 것은 여기서 막지 못한다.
  mq_open: 240, mq_unlink: 241, mq_timedsend: 242, mq_timedreceive: 243, mq_notify: 244, mq_getsetattr: 245,
  // 커널 키링. 컨테이너 런타임의 기본 필터도 거절하지만 그 설정에 기대지 않는다.
  add_key: 248, request_key: 249, keyctl: 250,
  // 확장 속성. 정리는 작업 공간의 루트를 남기므로 루트에 붙인 속성도 남는다.
  setxattr: 188, lsetxattr: 189, fsetxattr: 190, setxattrat: 463,
  // io_uring은 확장 속성 쓰기를 호출 없이 커널에 맡겨 위의 거절을 지나친다.
  io_uring_setup: 425, io_uring_enter: 426, io_uring_register: 427,
};

// 다른 프로세스를 고를 수 있는 호출. 대리(PID 1)에 건 값은 다음 역할 프로그램이 물려받는다. 적은 인자가 모두 맞을 때(부른 자신)만 허락한다.
const SELF_ONLY: Readonly<Record<string, { readonly nr: number; readonly args: readonly (readonly [index: number, value: number])[] }>> = {
  prlimit64: { nr: 302, args: [[0, 0]] },
  sched_setaffinity: { nr: 203, args: [[0, 0]] },
  sched_setscheduler: { nr: 144, args: [[0, 0]] },
  sched_setparam: { nr: 142, args: [[0, 0]] },
  sched_setattr: { nr: 314, args: [[0, 0]] },
  // PRIO_PROCESS와 자기 번호 0. 그룹·사용자로 고르면 대리가 함께 잡힌다.
  setpriority: { nr: 141, args: [[0, 0], [1, 0]] },
  // IOPRIO_WHO_PROCESS와 자기 번호 0.
  ioprio_set: { nr: 251, args: [[0, 1], [1, 0]] },
};

const ALLOW = 0x7fff0000;
// "kill"은 판을 올렸을 때 막은 호출을 쓰는지 재는 필터다(쓴 프로세스가 SIGSYS로 끝난다). 제품은 늘 "refuse"(EPERM)다.
const ACTION = { refuse: 0x00050001, kill: 0x80000000 } as const;
export type SealAction = keyof typeof ACTION;

// 고전 BPF의 명령: 틀에서 32비트 읽기, 같으면/크거나 같으면 뛰기, 끝내기.
const LOAD = 0x20;
const JUMP_EQUAL = 0x15;
const JUMP_AT_LEAST = 0x35;
const RETURN = 0x06;
// struct seccomp_data의 자리와 값.
const NR_AT = 0;
const ARCH_AT = 4;
const ARGS_AT = 16;
const AUDIT_ARCH_X86_64 = 0xc000003e;
// x32 ABI의 번호는 이 비트가 켜져 있어 아래의 번호 비교를 지나친다.
const X32_BIT = 0x40000000;

// 필터의 바이트(struct sock_filter의 배열). 64비트가 아닌 부름(int 0x80)과 x32는 번호를 보지 않고 거절한다.
function filterBytes(action: SealAction): Uint8Array<ArrayBuffer> {
  const refused = Object.values(REFUSED);
  const selfOnly = Object.values(SELF_ONLY);
  const allowAt = 4 + refused.length + selfOnly.length;
  const blocks: number[] = [];
  let refuseAt = allowAt + 1;
  for (const { args } of selfOnly) {
    blocks.push(refuseAt);
    refuseAt += args.length * 2 + 1;
  }
  const bytes = new Uint8Array((refuseAt + 1) * 8);
  const view = new DataView(bytes.buffer);
  let at = 0;
  // 뛸 자리는 다음 명령부터 센 거리이고 한 바이트다.
  const push = (code: number, value: number, yes = at + 1, no = at + 1) => {
    if (yes - at - 1 > 255 || no - at - 1 > 255) throw new Error("jump_too_far");
    view.setUint16(at * 8, code, true);
    view.setUint8(at * 8 + 2, yes - at - 1);
    view.setUint8(at * 8 + 3, no - at - 1);
    view.setUint32(at * 8 + 4, value, true);
    at += 1;
  };
  push(LOAD, ARCH_AT);
  push(JUMP_EQUAL, AUDIT_ARCH_X86_64, undefined, refuseAt);
  push(LOAD, NR_AT);
  push(JUMP_AT_LEAST, X32_BIT, refuseAt);
  for (const nr of refused) push(JUMP_EQUAL, nr, refuseAt);
  selfOnly.forEach(({ nr }, i) => push(JUMP_EQUAL, nr, blocks[i]));
  push(RETURN, ALLOW);
  for (const { args } of selfOnly) {
    for (const [index, value] of args) {
      push(LOAD, ARGS_AT + index * 8);
      push(JUMP_EQUAL, value, undefined, refuseAt);
    }
    push(RETURN, ALLOW);
  }
  push(RETURN, ACTION[action]);
  return bytes;
}

const SYS_SECCOMP = 317n;
const SECCOMP_SET_MODE_FILTER = 1n;
const SECCOMP_FILTER_FLAG_TSYNC = 1n;
const SYS_MSGCTL = 71n;
const IPC_INFO = 3n;

// 필터를 걸고, 모든 스레드에 걸렸는지와 실제로 거절하는지 본 뒤에만 true다. 어느 단계든 실패하면 false이고 대리는 뜨지 않는다.
export function seal(action: SealAction = "refuse"): boolean {
  let libc: ReturnType<typeof open> | null = null;
  try {
    const before = filterCounts();
    const filter = filterBytes(action);
    // struct sock_fprog: 명령 수와 명령의 주소.
    const program = new DataView(new ArrayBuffer(16));
    program.setUint16(0, filter.length / 8, true);
    program.setBigUint64(8, BigInt(ptr(filter)), true);
    libc = open();
    // TSYNC는 걸지 못한 스레드가 있으면 -1이 아니라 그 스레드의 번호를 돌려준다. 0만 성공이다.
    if (Number(libc.symbols.syscall(SYS_SECCOMP, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC, ptr(program))) !== 0) return false;
    if (!everyThreadSealed(before, filterCounts())) return false;
    // msgctl(IPC_INFO)는 아무것도 만들지 않고 권한도 보지 않는다. 막히지 않았으면 0 이상을 돌려준다. "kill"이면 대리가 죽어 부르지 않는다.
    return action === "kill" || Number(libc.symbols.syscall(SYS_MSGCTL, 0n, IPC_INFO, ptr(new Uint8Array(64)))) === -1;
  } catch {
    return false;
  } finally {
    libc?.close();
  }
}

// 걸기 전의 어느 스레드보다도 모든 스레드의 필터가 많아야 한다. 하나도 읽지 못했으면 모름이라 false다.
export function everyThreadSealed(before: readonly number[], after: readonly number[]): boolean {
  return before.length > 0 && after.length > 0 && Math.min(...after) > Math.max(...before);
}

// 이 프로세스의 스레드마다 걸린 필터 수. 읽는 사이 끝난 스레드만 뺀다. 수를 알 수 없는 스레드가 있으면 던진다.
function filterCounts(): number[] {
  const counts: number[] = [];
  for (const thread of readdirSync("/proc/self/task")) {
    let status: string;
    try {
      status = readFileSync(`/proc/self/task/${thread}/status`, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") continue;
      throw error;
    }
    const count = /^Seccomp_filters:\s+(\d+)$/m.exec(status);
    if (count === null) throw new Error("no_filter_count");
    counts.push(Number(count[1]));
  }
  return counts;
}

function open() {
  return dlopen("libc.so.6", {
    syscall: { args: [FFIType.i64, FFIType.u64, FFIType.u64, FFIType.ptr], returns: FFIType.i64 },
  });
}
