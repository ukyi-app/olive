// 자기에게 대리의 필터(src/agent/seal.ts)를 걸어 보고 답과 앞뒤의 사실을 JSON 한 줄로 찍는 자식이다. 시험 파일이 아니다.
//   bun test/agent/seal-outcome.ts [pretend|blind]
// 함정: 시험 프로세스 안에서 seal()을 부르지 않는다. 걸리면 벗을 수 없어 남은 시험이 모두 필터를 물려받는다.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { readFileSync } from "node:fs";
import { seal } from "../../src/agent/seal.ts";

// 부른 스레드에 걸린 필터 수.
const filters = () => Number(/^Seccomp_filters:\s+(\d+)$/m.exec(readFileSync("/proc/thread-self/status", "utf8"))![1]);

const libc = dlopen("libc.so.6", {
  prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
  syscall: { args: [FFIType.i64, FFIType.u64, FFIType.u64, FFIType.ptr], returns: FFIType.i64 },
  getrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  setrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
});
const SYS_SECCOMP = 317;
const SYS_MSGCTL = 71;

// 필터를 거는 호출은 걸지 않은 채 성공(0)을 답하고, seal()이 끝에 불러 보는 msgctl은 거절되는 환경을 만든다.
// 이때 걸리지 않은 것을 아는 자리는 스레드마다 필터 수를 세는 확인 하나다.
function pretend(): void {
  const PR_SET_NO_NEW_PRIVS = 38;
  const PR_SET_SECCOMP = 22;
  const SECCOMP_MODE_FILTER = 2n;
  const ERRNO = 0x00050000;
  const EPERM = 1;
  // struct sock_filter: code, jt, jf, k.
  const commands: [number, number, number, number][] = [
    [0x20, 0, 0, 0],
    [0x15, 2, 0, SYS_SECCOMP],
    [0x15, 2, 0, SYS_MSGCTL],
    [0x06, 0, 0, 0x7fff0000],
    [0x06, 0, 0, ERRNO],
    [0x06, 0, 0, ERRNO | EPERM],
  ];
  const filter = new DataView(new ArrayBuffer(commands.length * 8));
  commands.forEach(([code, yes, no, value], i) => {
    filter.setUint16(i * 8, code, true);
    filter.setUint8(i * 8 + 2, yes);
    filter.setUint8(i * 8 + 3, no);
    filter.setUint32(i * 8 + 4, value, true);
  });
  const program = new DataView(new ArrayBuffer(16));
  program.setUint16(0, commands.length, true);
  program.setBigUint64(8, BigInt(ptr(filter)), true);
  if (libc.symbols.prctl(PR_SET_NO_NEW_PRIVS, 1n, 0n, 0n, 0n) !== 0) throw new Error("no_new_privs");
  if (libc.symbols.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, BigInt(ptr(program)), 0n, 0n) !== 0) throw new Error("set_seccomp");
  // 주소가 없는 필터는 커널에 닿으면 EFAULT다. 0이면 위의 필터가 대신 답한 것이다.
  if (Number(libc.symbols.syscall(BigInt(SYS_SECCOMP), 1n, 0n, null)) !== 0) throw new Error("not_pretending");
}

// 파일을 더 열 수 없어 필터 수를 읽지 못하는 환경을 만든다. 돌려준 함수가 한도를 되돌린다.
function blind(): () => void {
  const RLIMIT_NOFILE = 7;
  // struct rlimit: 지금 한도와 최대 한도.
  const limit = new BigUint64Array(2);
  if (libc.symbols.getrlimit(RLIMIT_NOFILE, ptr(limit)) !== 0) throw new Error("getrlimit");
  const none = new BigUint64Array([0n, limit[1]!]);
  if (libc.symbols.setrlimit(RLIMIT_NOFILE, ptr(none)) !== 0) throw new Error("setrlimit");
  return () => {
    if (libc.symbols.setrlimit(RLIMIT_NOFILE, ptr(limit)) !== 0) throw new Error("setrlimit");
  };
}

const mode = process.argv[2];
if (mode === "pretend") pretend();
const before = filters();
const restore = mode === "blind" ? blind() : () => {};
const sealed = seal();
restore();
console.log(JSON.stringify({ sealed, added: filters() - before }));
