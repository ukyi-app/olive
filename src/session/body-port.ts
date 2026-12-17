// 본체 포트(start.ts의 BodyPort)의 실제 구현 중 제어 컨테이너 쪽: 실행마다 새 폴더를 만들고, hc core를 정리한 환경으로 띄우고,
// 중계 폴더의 자격 소켓으로 본체 init에게 자격 값을 한 번 넘긴다(설계 2.3의 4~6, J7).
//
// - 띄우는 계획은 설정 값(hc 실행 파일 경로, 폴더)과 이 파일의 고정 값으로만 만든다. core의 환경은 PATH·HOME·TMPDIR 셋뿐이고 자격이 없다.
// - 자격 값은 소켓으로만 나간다. 디스크·로그·argv·환경에 쓰지 않는다. 로그에는 결과 이름과 상대 pid·uid만 남긴다.
// - started: 본체 uid의 연결이 값을 다 받았고 core가 살아 있다. 뒤 조각이 여기에 중계 터미널의 첫 idle 확인을 더한다(설계 2.3의 8).
// - 띄우지 못하면 core를 끝내고(SIGTERM, 유예 뒤 SIGKILL) 서로 다른 이름(BodyFailure)으로 돌려준다. 부른 쪽은 모두 같은
//   report_session_broken(main_exited)로 잇고 이름은 로그에만 남긴다.
// - 함정: 실행 폴더는 지우지 않는다. 앞 세대의 폴더를 언제 지울지는 정하지 않았다(설계 N3).
import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { type SessionChild, spawnChild } from "./child.ts";
import { type HandOff, offerCredential, type PeerOf } from "./credential-socket.ts";
import { CREDENTIAL_SOCKET } from "./relay-layout.ts";
import type { BodyFailure, BodyLaunch, BodyPort } from "./start.ts";

// core에 주는 PATH. 실행기 자신의 PATH를 물려주지 않는다.
const CORE_PATH = "/usr/local/bin:/usr/bin:/bin";
export { CREDENTIAL_SOCKET } from "./relay-layout.ts";
// 자격 소켓 파일의 권한: 본체 uid는 제어와 그룹을 나누지 않아 기타 권한으로 붙는다. 누가 받는지는 상대 uid 확인이 가른다.
const CREDENTIAL_SOCKET_MODE = 0o606;

export interface BodyProcessOptions {
  readonly hcBin: string;
  // 제어 전용 실행 폴더의 뿌리(core의 HOME·TMPDIR이 그 아래에 실행마다 생긴다).
  readonly sessionDir: string;
  // 본체에 읽기 전용으로 붙는 중계 폴더의 뿌리(자격 소켓이 그 아래에 실행마다 생긴다).
  readonly relayDir: string;
  readonly bodyUid: number;
  // 자격 소켓이 본체의 연결을 기다리는 상한.
  readonly handoffMs: number;
  // core를 끝낼 때 SIGTERM 뒤 SIGKILL까지의 유예.
  readonly graceMs: number;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  readonly log: (line: string) => void;
  readonly peerOf?: PeerOf;
  // 시험이 띄운 core의 pid를 보는 자리.
  readonly onSpawned?: (pid: number) => void;
}

export interface BodyProcessPort extends BodyPort {
  // 띄운 core를 끝낸다(유예 뒤 강제). 실행기가 멈출 때 부른다.
  stop(): Promise<void>;
}

const failed = (reason: BodyFailure): BodyLaunch => ({ kind: "failed", reason });

type Outcome = HandOff | { readonly kind: "child_exited" } | { readonly kind: "handoff_timeout" } | { readonly kind: "aborted" };

// 값을 넘겼어도 core가 그 사이 끝났으면 child_exited다. 부른 쪽의 중단(close 포함)은 aborted다.
function reasonOf(outcome: Outcome, aborted: boolean): BodyFailure {
  switch (outcome.kind) {
    case "delivered":
      return aborted ? "aborted" : "child_exited";
    case "closed":
    case "aborted":
      return "aborted";
    default:
      return outcome.kind;
  }
}

export function createBodyProcessPort(options: BodyProcessOptions): BodyProcessPort {
  let current: SessionChild | null = null;
  let launching = false;

  const launch = async (credential: Uint8Array, signal: AbortSignal): Promise<BodyLaunch> => {
    const id = randomBytes(16).toString("hex");
    const home = join(options.sessionDir, id, "home");
    const tmp = join(options.sessionDir, id, "tmp");
    const relay = join(options.relayDir, id);
    try {
      await mkdir(home, { recursive: true, mode: 0o700 });
      await mkdir(tmp, { recursive: true, mode: 0o700 });
      await mkdir(relay, { recursive: true, mode: 0o755 });
    } catch {
      return failed("prepare_failed");
    }
    // 폴더 준비의 await 뒤 띄우기 직전에 중단을 다시 본다.
    if (signal.aborted) return failed("aborted");
    const spawned = spawnChild(
      { program: options.hcBin, argv: ["serve"], cwd: home, env: { PATH: CORE_PATH, HOME: home, TMPDIR: tmp } },
      { graceMs: options.graceMs, setTimer: options.setTimer },
    );
    if (!spawned.ok) return failed("spawn_failed");
    const child = spawned.child;
    current = child;
    options.onSpawned?.(child.pid);
    const path = join(relay, CREDENTIAL_SOCKET);
    const offer = offerCredential({ path, mode: CREDENTIAL_SOCKET_MODE, uid: options.bodyUid, value: credential, chmod: chmodSync, ...(options.peerOf === undefined ? {} : { peerOf: options.peerOf }) });
    let cancel: () => void = () => {};
    let onAbort: () => void = () => {};
    let outcome: Outcome;
    try {
      outcome = await Promise.race<Outcome>([
        offer.done,
        child.exited.then(() => ({ kind: "child_exited" as const })),
        new Promise<Outcome>((resolve) => (cancel = options.setTimer(options.handoffMs, () => resolve({ kind: "handoff_timeout" })))),
        new Promise<Outcome>((resolve) => {
          onAbort = () => resolve({ kind: "aborted" });
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      cancel();
      signal.removeEventListener("abort", onAbort);
      offer.close();
      await rm(path, { force: true }).catch(() => {});
    }
    if (outcome.kind === "delivered" && child.running() && !signal.aborted) {
      options.log(`자격 값을 본체에 넘겼다(상대 pid ${outcome.peer.pid}, uid ${outcome.peer.uid})`);
      return { kind: "started" };
    }
    const reason = reasonOf(outcome, signal.aborted);
    if (outcome.kind === "peer_mismatch") options.log(`자격 소켓의 상대가 본체가 아니다(pid ${outcome.peer.pid}, uid ${outcome.peer.uid})`);
    await child.stop();
    if (current === child) current = null;
    return failed(reason);
  };

  return {
    launch: async ({ credential, signal }) => {
      if (signal.aborted) return failed("aborted");
      if (launching || current?.running() === true) return failed("busy");
      launching = true;
      try {
        return await launch(credential, signal);
      } finally {
        launching = false;
      }
    },
    stop: async () => {
      const child = current;
      current = null;
      if (child !== null) await child.stop();
    },
  };
}
