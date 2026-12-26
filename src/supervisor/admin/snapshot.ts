// 감독 관리 통로의 사본 보류 확인(snapshot-hold, 읽기)과 풀기(release-snapshot, 쓰기). 사본에서 뜬 장부는 관리자가 대조를 마쳤다고 적을 때까지
// 새 일을 열지 않는다(ledger.md "사본에서 뜬 장부의 보류"). 이 파일은 그 기록을 적는 장부 연산 confirmSnapshotReconciled 하나를 부른다.
// 설명은 README "감독 관리 통로"의 "사본 보류 풀기"다. 설정 없이 늘 받는다. 접수 닫힘·정지 중에도 받는다: 보류 중에는 현관의 정지 풀기가
// snapshot_hold로 거절되므로, 정지를 거절 조건으로 두면 두 풀기가 서로를 기다린다.
//
// 두 명령은 같은 조사(survey)로 막는 까닭을 정한다. 쓰기는 조사와 장부 호출을 한 동기 구간에서 해, 확인한 뒤 바뀐 상태로 풀지 않는다.
// 함정: 이 파일에 await를 들이면 조사와 호출 사이에 다른 장부 쓰기와 연결 사건이 낄 수 있다.
//
// 쓰기의 차례: 칸 검사 → 조사(상태 읽기, 시각, 이웃, 복원 판정, 장부 읽기) → 식별 대조 → 이미 풀림 → 막는 까닭 → 쓰기 함수 꺼내기 → 문 한 번 →
// 호출 하나 → 답 대조 → 기록 한 줄. 이미 풀림을 막는 까닭보다 먼저 보는 까닭: 답을 잃은 관리자가 같은 명령을 다시 불렀을 때, 풀린 뒤
// 연결이 바뀌었어도 같은 결과를 받아야 한다.
// 함정: 풀어도 접수는 닫힌 채다. 장부 연산이 진행 중이던 복원 시도를 끝내므로, 감독이 다시 떠 1단계부터 대조해야 열린다.
import { type Ledger, LedgerInputError } from "../../ledger/index.ts";
import { UUID } from "../../ledger/input.ts";
import {
  type AdminArgs,
  type AdminReply,
  LEDGER_REFUSALS,
  type LedgerRefusal,
  type RefusedReason,
  SNAPSHOT_BLOCKERS,
  SNAPSHOT_CHECKS,
  SNAPSHOT_RELEASE_FIELDS,
  type SnapshotBlocker,
  type SnapshotHold,
  type UnknownReason,
} from "./protocol.ts";
import { type AdminSources, readStatus } from "./status.ts";

// 감독 로그 한 줄(admin_snapshot). 관리자의 확인(checkedBy)을 담을 장부 칸이 없어, 풀었다는 말과 함께 남는 곳은 이 줄뿐이다.
export interface SnapshotNote {
  readonly [field: string]: string | null;
  readonly snapshotId: string | null;
  readonly checkedBy: string | null;
  readonly result: string;
  readonly reason: string | null;
}

export interface SnapshotPeers {
  // 지금 이번 복원기로 인사한 연결이 정확히 하나가 아닌 필수 실행기의 수. 표를 읽지 못하면 null이다.
  readonly missing: number | null;
  // 붙은 실행기들이 인사에서 안다고 한 실행 ID.
  readonly reported: readonly string[];
  // 필수 세션 실행기의 이름.
  readonly sessions: readonly string[];
}

export interface SnapshotPorts {
  readonly ledger: Pick<Ledger, "confirmSnapshotReconciled" | "peekSnapshot">;
  // 이번 프로세스의 복원 5단계가 접수를 닫은 까닭. 5단계 전이면 null이다.
  readonly closedBecause: () => readonly string[] | null;
  // 연결 표의 메모리만 본다(장부를 읽지 않는다).
  readonly peers: () => SnapshotPeers;
  // 자리 풀기와 같은 문(release.ts의 ReleasePorts.gate).
  readonly gate: (limit: number) => "open" | "closed" | "restore_not_done" | "late";
  readonly note: (fields: SnapshotNote) => void;
}

// 5단계가 접수를 닫은 까닭 가운데 풀기를 막지 않는 것: 보류 자신과, 풀린 뒤에도 접수를 따로 닫는 정지·정지 준비.
const NOT_BLOCKING: readonly string[] = ["snapshot_hold", "stopped", "stop_preparing"];

const refused = (reason: RefusedReason): AdminReply => ({ kind: "refused", reason });
const unknown = (reason: UnknownReason): AdminReply => ({ kind: "unknown", reason });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

type Survey = { readonly ok: true; readonly hold: SnapshotHold; readonly alive: boolean; readonly now: number } | { readonly ok: false; readonly reply: AdminReply };

// 던지면 부르는 쪽이 read_threw로 답한다. 어느 읽기든 모르면 모름이고, 막는 까닭이 없다고 지어내지 않는다.
function survey(sources: AdminSources, ports: SnapshotPorts): Survey {
  const stopped = (reply: AdminReply): Survey => ({ ok: false, reply });
  const status = readStatus(sources);
  if (!status.known) return stopped(unknown(status.reason));
  const clock = sources.now();
  if (clock.state !== "ok" || !Number.isSafeInteger(clock.at) || clock.at <= 0) return stopped(unknown("clock_unavailable"));
  const closed = ports.closedBecause();
  if (closed === null) return stopped(unknown("restore_not_done"));
  const peers = ports.peers();
  const read = ports.ledger.peekSnapshot({ now: clock.at, reported: peers.reported });
  if (read.known !== true) return stopped(unknown("ledger_unreadable"));
  const { origin, pendingInputs, outsideRuns, sessionExecutor, pauseUntil } = read.value;
  if (origin === null) return stopped(refused("not_snapshot"));
  const found = new Set<string>(closed.filter((reason) => !NOT_BLOCKING.includes(reason)));
  if (peers.missing !== 0) found.add("executor_missing");
  if (outsideRuns !== 0) found.add("run_outside_ledger");
  if (sessionExecutor !== null && !peers.sessions.includes(sessionExecutor)) found.add("session_slot_stuck");
  // 말이 모르는 까닭은 빼고 낼 수 없다: 빼면 막는 까닭이 없다고 읽힌다.
  if ([...found].some((reason) => !(SNAPSHOT_BLOCKERS as readonly string[]).includes(reason))) return stopped(unknown("out_of_range"));
  const blockers: SnapshotBlocker[] = origin.held ? SNAPSHOT_BLOCKERS.filter((blocker) => found.has(blocker)) : [];
  return {
    ok: true,
    now: clock.at,
    alive: status.status.alive,
    hold: {
      snapshotId: origin.snapshotId,
      takenAt: origin.takenAt,
      held: origin.held,
      reconciledAt: origin.reconciledAt,
      blockers,
      stop: status.status.stop,
      pendingInputs,
      slotRuns: status.status.running,
      sessionExecutor,
      pauseUntil,
    },
  };
}

// snapshot-hold: 칸이 없다. 장부에도 로그에도 적지 않는다.
export function snapshotHoldHandler(sources: AdminSources, ports: SnapshotPorts): (args: AdminArgs) => AdminReply {
  return (args) => {
    if (Object.keys(args).length !== 0) return refused("malformed");
    try {
      const found = survey(sources, ports);
      return found.ok ? { kind: "snapshot_hold", snapshot: found.hold } : found.reply;
    } catch {
      return unknown("read_threw");
    }
  };
}

function parse(args: AdminArgs): { readonly snapshotId: string; readonly checkedBy: string } | null {
  const keys = Object.keys(args);
  if (keys.length !== SNAPSHOT_RELEASE_FIELDS.length || !SNAPSHOT_RELEASE_FIELDS.every((field) => Object.hasOwn(args, field))) return null;
  const { snapshotId, checkedBy } = args;
  if (typeof snapshotId !== "string" || !UUID.test(snapshotId) || !(SNAPSHOT_CHECKS as readonly unknown[]).includes(checkedBy)) return null;
  return { snapshotId, checkedBy: checkedBy as string };
}

// 장부의 답을 넘긴 값과 대조한다. ok:false는 되돌려진 트랜잭션이라 적힌 것이 없다. 성공인데 넘긴 값과 다르면 무엇이 적혔는지 모른다.
function verdictOf(written: unknown, snapshotId: string, now: number): AdminReply {
  if (!isRecord(written)) return unknown("write_unknown");
  if (written.ok === false) {
    const reason = written.reason;
    return (LEDGER_REFUSALS as readonly unknown[]).includes(reason) ? { kind: "refused", reason: "ledger_refused", refusal: reason as LedgerRefusal } : unknown("write_unknown");
  }
  const origin = written.origin;
  if (written.ok !== true || !isRecord(origin) || origin.snapshotId !== snapshotId || origin.held !== false || origin.reconciledAt !== now) return unknown("write_unknown");
  return { kind: "snapshot_release", snapshot: { outcome: "released", snapshotId, reconciledAt: now } };
}

// limit은 관리 소켓이 이 요청 한 줄에 정한 기한이다. 쓰기는 그 기한 정각 전에만 부른다.
export function releaseSnapshotHandler(sources: AdminSources, ports: SnapshotPorts): (args: AdminArgs, limit: number) => AdminReply {
  const answer = (snapshotId: string, limit: number): AdminReply => {
    let calling = false;
    try {
      const found = survey(sources, ports);
      if (!found.ok) return found.reply;
      const { hold, now } = found;
      if (hold.snapshotId !== snapshotId) return refused("snapshot_mismatch");
      if (!hold.held) return hold.reconciledAt === null ? unknown("out_of_range") : { kind: "snapshot_release", snapshot: { outcome: "already_released", snapshotId, reconciledAt: hold.reconciledAt } };
      if (!found.alive) return refused("not_alive");
      const blocker = hold.blockers[0];
      if (blocker !== undefined) return { kind: "refused", reason: "not_reconciled", blocker };
      const ledger = ports.ledger;
      const confirm = ledger.confirmSnapshotReconciled;
      if (typeof confirm !== "function") return unknown("read_threw");
      const gate = ports.gate(limit);
      if (gate === "restore_not_done") return unknown("restore_not_done");
      if (gate !== "open") return refused(gate === "late" ? "late" : "not_alive");
      calling = true;
      return verdictOf(confirm.call(ledger, { snapshotId, now }), snapshotId, now);
    } catch (error) {
      // 장부의 입력 오류는 트랜잭션을 열기 전에 던진다(적힌 것이 없다).
      if (calling && error instanceof LedgerInputError) return refused("malformed");
      return unknown(calling ? "write_unknown" : "read_threw");
    }
  };
  return (args, limit) => {
    const parsed = parse(args);
    const reply = parsed === null ? refused("malformed") : answer(parsed.snapshotId, limit);
    try {
      ports.note(noteOf(parsed, reply));
    } catch {
      // 기록 실패는 답에 영향을 주지 않는다.
    }
    return reply;
  };
}

function noteOf(parsed: ReturnType<typeof parse>, reply: AdminReply): SnapshotNote {
  const head = { snapshotId: parsed?.snapshotId ?? null, checkedBy: parsed?.checkedBy ?? null };
  if (reply.kind === "snapshot_release") return { ...head, result: reply.snapshot.outcome, reason: null };
  if (reply.kind === "refused") return { ...head, result: "refused", reason: reply.blocker ?? reply.refusal ?? reply.reason };
  return { ...head, result: "unknown", reason: reply.kind === "unknown" ? reply.reason : "malformed" };
}
