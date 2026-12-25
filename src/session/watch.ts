// 시작된 본체의 깨짐 감시(설계 2.6, D-52). body-port.ts가 started 뒤에 걸고, 처리(start.ts)가 그 끝을 report_session_broken으로 잇는다.
//
// 무엇을 보고 깨졌다고 보는가(제어 컨테이너에서 보이는 것만 본다. 본체 컨테이너의 프로세스는 보이지 않는다):
// - core(hc serve)가 끝났다 → relay_lost. 중계 터미널은 holder가 쥐어 남을 수 있다(relay-serve.ts 머리 주석). 끝난 core에는 hc 명령을 부르지
//   않으므로(core를 새로 띄울 수 있다) 남은 터미널은 감독의 session_stop 뒤 파드 전체 재시작이 거둔다.
// - 중계 프로그램(relay-serve.ts)이 relay.end를 남겼다(중계 터미널의 프로그램이 끝났다):
//   - peer_closed(본체 쪽이 중계 연결을 닫음) → main_exited. 본체 init은 중계가 끊겨도 스스로 닫지 않고, Claude가 끝나면 끝난다(src/body/init.ts).
//   - 그 밖(쓰기 실패·쌓임 상한·소켓 오류·터미널이 닫힘·모르는 꼴) → relay_lost.
// - 파드 네트워크에 제어가 열지 않은 수신점이 있다(D-250, listeners.ts) → relay_lost. 계약 v1의 원인 이름에 정책 위반이 없어 가장 가까운
//   이름을 쓰고, 근거(listener_found·listener_unverified)는 로그로 가른다(src/contract/session-io.md). 본체 포트는 이때 중계 터미널을 끊는다.
// main_restarted_alone은 내지 않는다: 본체 컨테이너만 다시 떠도 제어 쪽에서는 앞 본체 init이 중계를 닫은 것(peer_closed)과 같게 보인다.
//
// 헛보고를 막는 것은 둘로 나뉜다. 이 파일은 cancel 뒤에는 아무것도 돌려주지 않는다(null): 포트가 스스로 core를 끝낼 때(멈춤·정지) 먼저 부른다.
// 정지를 받았는지·이미 보고했는지·시작 전인지는 부른 쪽(start.ts)이 저장소로 본다.
import { readFile } from "node:fs/promises";
import type { SESSION_BROKEN_CAUSES } from "../contract/v1/index.ts";
import type { ListenerVerdict } from "./listeners.ts";
import type { RelayEnd } from "./relay-socket.ts";

export type BrokenCause = Exclude<(typeof SESSION_BROKEN_CAUSES)[number], "main_restarted_alone">;

// 로그에만 남기는 근거 이름.
export type BreakReason =
  | "core_exited"
  | "relay_peer_closed"
  | "relay_closed"
  | "relay_stopped"
  | "relay_refused"
  | "relay_end_unreadable"
  | "listener_found"
  | "listener_unverified"
  // 감시가 본 깨짐이 아니라 제어가 정한 새로 열기다(start.ts의 reopen).
  | "turn_failed";

export interface BodyBreak {
  readonly cause: BrokenCause;
  readonly reason: BreakReason;
  // 로그에만 남기는 덧붙임(수신점의 표 이름과 inode). 본체가 정한 글자(경로)는 싣지 않는다.
  readonly detail?: string;
}

export interface BodyWatch {
  // 깨짐을 보면 그 근거로, cancel이 먼저면 null로 한 번 풀린다.
  readonly broken: Promise<BodyBreak | null>;
  cancel(): void;
}

export interface BodyWatchOptions {
  // core가 끝나면 풀린다.
  readonly coreExited: Promise<unknown>;
  // 지금 실행의 relay.end 경로.
  readonly endFile: string;
  readonly pollMs: number;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  // 시험이 읽기를 바꾸는 자리. 없으면 null(파일 없음), 읽지 못하면 던진다.
  readonly readEnd?: (path: string) => Promise<string | null>;
  // 수신점 검사와 그 간격. 없으면 보지 않는다.
  readonly listeners?: { readonly check: () => Promise<ListenerVerdict>; readonly everyMs: number };
}

const readEndFile = (path: string) =>
  readFile(path, "utf8").catch((error: unknown) => {
    if ((error as { code?: string } | null)?.code === "ENOENT") return null;
    throw error;
  });

// relay.end 한 줄을 깨짐 근거로 바꾼다. 꼴이 틀리면 relay_end_unreadable(relay_lost)이다.
export function relayEndBreak(text: string): BodyBreak {
  let kind: unknown;
  try {
    const value = JSON.parse(text) as { end?: unknown } | null;
    kind = typeof value === "object" && value !== null && Object.keys(value).length === 1 ? value.end : undefined;
  } catch {
    kind = undefined;
  }
  const known: Record<RelayEnd["kind"], BodyBreak> = {
    peer_closed: { cause: "main_exited", reason: "relay_peer_closed" },
    closed: { cause: "relay_lost", reason: "relay_closed" },
    stopped: { cause: "relay_lost", reason: "relay_stopped" },
    peer_mismatch: { cause: "relay_lost", reason: "relay_refused" },
    peer_unverified: { cause: "relay_lost", reason: "relay_refused" },
    socket_failed: { cause: "relay_lost", reason: "relay_refused" },
  };
  return typeof kind === "string" && Object.hasOwn(known, kind) ? known[kind as RelayEnd["kind"]] : { cause: "relay_lost", reason: "relay_end_unreadable" };
}

export function watchBody(options: BodyWatchOptions): BodyWatch {
  const read = options.readEnd ?? readEndFile;
  let settled = false;
  let resolve!: (value: BodyBreak | null) => void;
  const broken = new Promise<BodyBreak | null>((r) => (resolve = r));
  let cancelTimer: () => void = () => {};
  const settle = (value: BodyBreak | null) => {
    if (settled) return;
    settled = true;
    cancelTimer();
    resolve(value);
  };
  const poll = async () => {
    if (settled) return;
    let found: BodyBreak | null;
    try {
      const text = await read(options.endFile);
      found = text === null ? null : relayEndBreak(text);
    } catch {
      found = { cause: "relay_lost", reason: "relay_end_unreadable" };
    }
    if (found !== null) return settle(found);
    if (!settled) cancelTimer = options.setTimer(options.pollMs, () => void poll());
  };
  let cancelScan: () => void = () => {};
  const listeners = options.listeners;
  const scan = async () => {
    if (settled || listeners === undefined) return;
    let verdict: ListenerVerdict;
    try {
      verdict = await listeners.check();
    } catch {
      verdict = { kind: "unverified", table: "unix" };
    }
    if (verdict.kind === "found") return settle({ cause: "relay_lost", reason: "listener_found", detail: `${verdict.listener.kind} inode ${verdict.listener.inode}` });
    if (verdict.kind === "unverified") return settle({ cause: "relay_lost", reason: "listener_unverified", detail: verdict.table });
    if (!settled) cancelScan = options.setTimer(listeners.everyMs, () => void scan());
  };
  void broken.then(() => cancelScan());
  void options.coreExited.then(() => settle({ cause: "relay_lost", reason: "core_exited" }));
  void poll();
  void scan();
  return { broken, cancel: () => settle(null) };
}
