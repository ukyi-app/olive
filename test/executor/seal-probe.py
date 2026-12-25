# 대리의 필터(src/agent/seal.ts)가 막아야 하는 호출을 하나씩 불러 "이름=ok" 또는 "이름=<errno 이름>"을 찍는다. 역할 프로그램 자리에서 돈다.
# 인자: 확장 속성을 붙여 볼 폴더. 막히지 않은 곳에서도 부모(PID 1)의 값은 바뀌지 않게 지금 값을 그대로 다시 넣는다.
# 번호는 seal.ts에서 가져오지 않고 따로 적는다. 가져오면 그쪽에서 빠진 호출을 여기서도 부르지 않는다.
import ctypes, errno, mmap, os, resource, struct, sys

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long


def call(nr, *args):
    ctypes.set_errno(0)
    got = libc.syscall(ctypes.c_long(nr), *[ctypes.c_long(a) if isinstance(a, int) else a for a in args])
    return got, ctypes.get_errno()


def show(name, result):
    got, code = result
    print(f"{name}={'ok' if got >= 0 else errno.errorcode.get(code, code)}", flush=True)
    return max(got, 0)


CREATE = 0o1600  # IPC_CREAT | 0600
folder = os.fsencode(sys.argv[1])
buf = ctypes.create_string_buffer(256)

shm = show("shmget", call(29, 0, 4096, CREATE))
at = show("shmat", call(30, shm, None, 0))
show("shmdt", call(67, ctypes.c_void_p(at)))
show("shmctl", call(31, shm, 0, None))

sem = show("semget", call(64, 0, 1, CREATE))
up = struct.pack("Hhh", 0, 1, 0)
show("semop", call(65, sem, up, 1))
show("semtimedop", call(220, sem, up, 1, None))
show("semctl", call(66, sem, 0, 0, 0))

msg = show("msgget", call(68, 0, CREATE))
show("msgsnd", call(69, msg, struct.pack("l8s", 1, b"note"), 8, 0o4000))
show("msgrcv", call(70, msg, buf, 8, 0, 0o4000))
show("msgctl", call(71, msg, 0, None))

queue = show("mq_open", call(240, b"olive-seal", os.O_CREAT | os.O_RDWR | os.O_NONBLOCK, 0o600, struct.pack("8l", 0, 1, 64, 0, 0, 0, 0, 0)))
show("mq_timedsend", call(242, queue, b"note", 4, 0, None))
show("mq_timedreceive", call(243, queue, buf, 64, None, None))
show("mq_notify", call(244, queue, None))
show("mq_getsetattr", call(245, queue, None, buf))
show("mq_unlink", call(241, b"olive-seal"))

# -2는 이 프로세스만의 키링이다.
show("add_key", call(248, b"user", b"olive-seal", b"x", 1, -2))
show("request_key", call(249, b"user", b"olive-seal", None, -2))
show("keyctl", call(250, 0, -2, 0))

fd = os.open(folder, os.O_RDONLY)
show("setxattr", call(188, folder, b"user.olive", b"x", 1, 0))
show("lsetxattr", call(189, folder, b"user.olive", b"x", 1, 0))
show("fsetxattr", call(190, fd, b"user.olive", b"x", 1, 0))
value = ctypes.create_string_buffer(b"x")
show("setxattrat", call(463, -100, folder, 0, b"user.olive", struct.pack("QII", ctypes.addressof(value), 1, 0), 16))

ring = show("io_uring_setup", call(425, 1, ctypes.create_string_buffer(120)))
show("io_uring_enter", call(426, ring, 0, 0, 0, None, 0))
show("io_uring_register", call(427, ring, 8, ctypes.create_string_buffer(16), 0))

limit = struct.pack("QQ", *[v & (2**64 - 1) for v in resource.getrlimit(resource.RLIMIT_MSGQUEUE)])
nice = os.getpriority(os.PRIO_PROCESS, 0)
cpus = sum(1 << cpu for cpu in os.sched_getaffinity(0)).to_bytes(128, "little")
attr = struct.pack("IIQiIQQQ", 48, 0, 0, nice, 0, 0, 0, 0)
io = call(252, 1, 0)[0]
for pid, tag in ((1, ""), (0, " self")):
    show("prlimit64" + tag, call(302, pid, resource.RLIMIT_MSGQUEUE, limit, None))
    show("sched_setaffinity" + tag, call(203, pid, 128, cpus))
    show("sched_setscheduler" + tag, call(144, pid, 0, struct.pack("i", 0)))
    show("sched_setparam" + tag, call(142, pid, struct.pack("i", 0)))
    show("sched_setattr" + tag, call(314, pid, attr, 0))
    show("setpriority" + tag, call(141, 0, pid, nice))
    show("ioprio_set" + tag, call(251, 1, pid, io))
# 그룹과 사용자로 고르는 길. 0은 부른 프로세스의 그룹·사용자이고 대리가 함께 든다.
show("setpriority group", call(141, 1, 0, nice))
show("setpriority user", call(141, 2, 0, nice))
show("ioprio_set group", call(251, 2, 0, io))
show("ioprio_set user", call(251, 3, 0, io))

show("x32 shmget", call(0x40000000 | 29, 0, 4096, CREATE))

# 32비트 부름: ipc(SHMGET). f(번호, 인자 넷)을 int 0x80으로 부르는 기계어다. 32비트 부름이 없는 커널에서는 신호로 끝나므로 자식에서 부른다.
sys.stdout.flush()
child = os.fork()
if child == 0:
    page = mmap.mmap(-1, 4096, prot=mmap.PROT_READ | mmap.PROT_WRITE | mmap.PROT_EXEC)
    page.write(bytes.fromhex("53 89f8 89f3 87d1 4489c6 31ff cd80 5b c3"))
    entry = ctypes.CFUNCTYPE(ctypes.c_int, *[ctypes.c_int] * 5)(ctypes.addressof(ctypes.c_char.from_buffer(page)))
    got = entry(117, 23, 0, 4096, CREATE)
    show("ia32 shmget", (got, -got if got < 0 else 0))
    os._exit(0)
status = os.waitpid(child, 0)[1]
if status != 0:
    print(f"ia32 shmget=status {status}")
