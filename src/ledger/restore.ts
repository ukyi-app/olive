// 재시작 복원(supervisor.md §8의 순서 1~5 가운데 장부 쪽). 순서를 강제한다: 앞 단계가 끝나지 않았는데 뒤 단계를 부르면 던진다.
// 복원기는 지시를 보내지 않는다. 무엇을 해야 하는지의 목록을 돌려주고, 보내는 일은 뒤 작업(실제 연결)이 한다.
// 실행기·현관·관측 중계는 아직 없으므로 포트로 받는다. 포트가 던지면(시간 초과 포함) "모름"이다.
//
// 1단계를 시작할 때마다 장부에 새 복원 시도를 연다. 앞 시도의 접수 허가는 그때 끝나고, 앞 시도의 늦은 응답은 장부를 바꾸지 못한다.
// 5단계는 지금의 시도와 정지 상태를 확인한 같은 동기 구간에서 완료 표시, 장부의 허가, 반환값을 정한다.
// 반환값은 그 순간의 판정이다. 그 뒤의 판단(stopGeneration, intakeOpen)은 단계 결과가 아니라 지금의 장부에서 읽는다.
import { CONTRACT as CONTRACT_V1, parsePrincipal, queriesAfterReconnect, type RunStatus } from "../contract/v1/index.ts";
import { CONTRACT as CONTRACT_V2 } from "../contract/v2/index.ts";
import {
  type Ledger,
  type PendingInputs,
  type PendingReport,
  type Read,
  RESTORE_KEY,
  type RestoreAttempt,
  type Run,
  type RunSightingObservation,
  type SlotHold,
  type SlotHoldObservation,
  type SnapshotOrigin,
  type StatusPeek,
} from "./ledger.ts";
import { SLOT_FREE, TERMINAL } from "./states.ts";

// ---- 포트(뒤 작업이 채운다) ----

// 권위 있는 정지 기록(현관의 정지 기록, §7.6). null은 "기록 없음", 던지면 모름. 꼴이 맞지 않는 답도 모름이다.
export interface StopAuthorityPort {
  latestStop(): Promise<{ generation: number; stopped: boolean } | null>;
}

// 그 이웃과의 인사에서 확인한 정책 revision의 대조 결과. 인사를 마치지 못했거나 확인하지 못했으면 "unknown"이다.
export type PeerPolicy = "match" | "mismatch" | "unknown";

// 이웃 하나의 응답. contract는 그 연결이 실제로 쓰는 계약 식별자 그대로다(다른 판의 이름으로 바꿔 싣지 않는다).
// policy는 인사에서 확인한 값만 싣는다. 현관의 행에서 칸이 없으면 모름으로 읽는다.
export interface PeerContractAnswer {
  peer: string;
  contract: string;
  policy?: PeerPolicy;
}

// 이웃(현관, 관측 중계, 실행기)이 쓰는 계약 판. 던지면 모름. 설정된 필수 이웃이 정확히 한 번씩 답해야 맞은 것으로 센다.
export interface PeersPort {
  contracts(): Promise<PeerContractAnswer[]>;
}

// 실행기 하나의 점유 응답. 검증을 통과한 hello·status_report의 낸 쪽 주체 이름과 runs만 넘긴다.
// full: 그 실행기가 쥔 실행 전부를 이번 복원에서 답했다(hello). 빈 runs는 "쥔 것이 없다"는 뜻이다.
// partial: 특정 실행만 물은 답이다(status_report). 그 밖의 점유는 말해 주지 않는다.
// 응답 행이 없으면 모름이다. 필수 실행기는 full 응답이 정확히 하나 있어야 확인된 것으로 센다.
// connection(full만, D-179·D-181): 그 인사를 받은 연결 번호. 점유를 읽은 순간에 붙인 값이다. 2단계는 장부 줄을 읽은 같은 동기 구간에서
// EarlierHellosPort.receiptsAfter로 그 연결·실행·세대에 인사 뒤 장부가 처음 받은 종료·정리 영수증을 읽는다. 그 가운데 하나가 지금 장부 줄의
// 종료·정리 증거(stopReceiptId·cleanedReceiptId)면 그 실행의 인사 항목은 그 영수증보다 낡은 상태다. 2단계는 그 항목을 상태 충돌·종료·다시
// 묻기의 근거로 쓰지 않는다(전체 점유 개수와 양성 관측에는 그대로 든다). 영수증보다 늦은 인사(다른 연결)는 그 연결에 받은 영수증이 없다.
// 함정: 영수증을 점유를 읽을 때 붙이면, 그 읽기와 장부 읽기 사이(await)에 같은 연결에서 받아 장부를 옮긴 영수증이 빠져 옛 인사가 슬롯을 막는다.
export interface OccupancyAnswer {
  executorId: string;
  coverage: "full" | "partial";
  runs: RunStatus[];
  connection?: number;
}

// 던지면 모름.
export interface OccupancyPort {
  occupancy(): Promise<OccupancyAnswer[]>;
}

// 현관에 작업 ID로 게시 결과를 묻는다. 던지면(시간 초과 포함) 모름이다. "게시 안 됨"으로 바꾸지 않는다.
export interface PublicationPort {
  lookup(frontJobId: string): Promise<{ kind: "confirmed"; outcome: "posted" | "not_posted" } | { kind: "pending" }>;
}

// 2단계를 받아들이기 전에 받은 전체 점유 답(인사)을 감독이 메모리에 모은 것(D-178). 같은 (실행 ID, 세대)에 받은 상태가 여럿이면
// 모두 싣는다. 지금의 연결 표(OccupancyPort)에서 빠진 앞 인사를 두 가지에만 쓴다: 장부 밖 실행의 점유 관측(활동 상태면 슬롯도 막는다)과,
// 장부의 대기 실행을 안다고 한 항목의 그 실행 ID 막기(D-179·D-180, 슬롯은 막지 않는다. addEarlier).
// overflowed: 모으는 쪽의 상한을 넘겨 버린 답이 있다. 그 실행기는 접수를 보류한다(occupancy_unresolved).
export interface EarlierHello {
  executorId: string;
  runs: Pick<RunStatus, "run_id" | "state" | "run_generation">[];
  overflowed: boolean;
}

// 메모리만 읽는 동기 포트. 던지면 모름(그 단계 실패)이다. 없으면 모은 것이 없다.
export interface EarlierHellosPort {
  hellos(): EarlierHello[];
  // 그 연결의 인사가 실은 (실행 ID, 세대)에, 인사 뒤 같은 연결에서 장부가 처음 받은 종료·정리 영수증 ID(OccupancyAnswer.connection).
  // 없으면 빈 배열이다(그 인사 항목을 낡았다고 보지 않아 더 막는 쪽으로 틀린다).
  receiptsAfter?(connection: number, runId: string, runGeneration: number): readonly string[];
}

export interface RestorePorts {
  stopAuthority: StopAuthorityPort;
  peers: PeersPort;
  occupancy: OccupancyPort;
  publications: PublicationPort;
  earlier?: EarlierHellosPort;
}

export interface RestoreOptions {
  // 응답을 반드시 받아야 하는 이웃의 이름(설정). 빠지거나 겹치면 접수를 열지 않는다.
  // 계약의 실행기 주체 이름인 항목은 필수 실행기다: 판 응답에 더해 이번 복원의 전체 점유 응답도 있어야 한다.
  requiredPeers: readonly string[];
}

// ---- 단계의 결과(호출자가 바꿔도 복원기의 판단은 바뀌지 않는 복사본) ----

export interface Step1 {
  stopGeneration: number;
  stopped: boolean;
  // 장부보다 새로운 기록을 포트에서 받아 적용했는가. 첫 설치 장부에서 둘 다 기록이 없어 0을 적었으면 "initialized".
  source: "ledger" | "authority" | "initialized";
}

export interface OccupancyMismatch {
  executorId: string;
  runId: string;
  // state: 양쪽 상태가 맞지 않는다. executor: 지정 실행기가 아닌 실행기가 보고했다. generation: 세대가 다르다.
  why: "state" | "executor" | "generation";
}

export interface Step2 {
  // 장부 밖 실행: 종료 대상. 세대는 그 실행을 닫는 지시(task_cancel·session_stop)의 run_generation으로만 쓴다.
  terminate: { executorId: string; runId: string; runGeneration: number; why: "outside_ledger" | "ended_in_ledger" }[];
  occupancyMismatches: OccupancyMismatch[];
  // 장부에 남긴 관측(slot_holds). 줄이 있는 실행 ID는 시작하지 않고, holdsSlot이면 그 종류의 슬롯도 막는다.
  holds: SlotHold[];
  // 주체 이름이 실행기 꼴이 아니라 어느 슬롯인지 모르는 실행기. 접수를 보류한다.
  unresolvedExecutors: string[];
  // 전체 점유 응답을 정확히 하나 받지 못한 필수 실행기(응답 없음, 부분 조회만, 겹침). 접수를 보류한다.
  occupancyUnconfirmed: string[];
  // 장부에는 종료 확인이 있는데 실행기는 아직 돌고 있다고 답한 실행. 3단계가 상태를 다시 묻는다.
  recheck: string[];
  contractMismatches: { peer: string; contract: string }[];
  // 정책이 맞다고 확인되지 않은 이웃. 아는 값이 아니거나 현관 행에 칸이 없으면 "unknown"이다.
  policyMismatches: { peer: string; policy: "mismatch" | "unknown" }[];
  missingPeers: string[];
  duplicatePeers: string[];
}

export interface Step3 {
  // 같은 실행 ID로 상태만 묻는다(새 실행 ID로 다시 보내지 않는다). 종료가 이미 증명된 실행은 2단계에서 어긋나지 않았다면 묻지 않는다.
  statusQueries: { executorId: string; runIds: string[] }[];
  // 이번 복원이 unknown_running으로 옮긴 실행. 끝났다고 증명될 때까지 슬롯을 막는다.
  markedUnknown: string[];
  // 종료 확인이 장부에 있어 결과 검사를 이어 갈 실행(checking).
  resumeChecks: string[];
  // ack를 냈지만 아직 업무에 반영하지 않은 보고(결과 보고는 저장 자리와 digest, 훅·세션 깨짐 보고는 signal이 있다).
  pendingReports: PendingReport[];
  // 자리를 쥔 채 남은 실행(상태 그대로).
  blocking: { runId: string; state: Run["state"] }[];
}

export interface Step4 {
  confirmed: string[];
  pending: string[];
  unknown: string[];
}

export type ClosedBecause = "snapshot_hold" | "stopped" | "stop_unknown" | "stop_changed" | "contract_mismatch" | "policy_mismatch" | "peer_unconfirmed" | "occupancy_unresolved" | "occupancy_unconfirmed" | "ledger_unwritable";

export interface Step5 {
  // 이 단계가 끝난 순간의 판정이다. 그 뒤의 판단은 intakeOpen()으로 읽는다.
  intakeMayOpen: boolean;
  closedBecause: ClosedBecause[];
  // 이 장부가 사본에서 떴으면 그 사실과 사본 시각. held면 관리자 대조 전이라 새 실행이 0건이다. 원본이면 null.
  snapshotOrigin: SnapshotOrigin | null;
  diagnosisPausedUntil: number | null;
  // 시작 후보: 이 실행 자체를 막는 사유(옛 세대, 점유 관측, 입력 취소·만료, 기한)가 없는 대기 실행이다.
  // 시작을 보장하지 않는다. 접수 허가, 슬롯, 예산·입력 digest(not_startable)는 시작 트랜잭션이 다시 본다.
  queued: string[];
  // 옛 실행 세대의 대기 실행. 시작하지 않는다(닫는 기록만).
  staleQueued: string[];
  // 입력이 취소된 대기 실행. 시작하지 않는다.
  cancelledQueued: string[];
  // 원문이나 실행 기한이 지난 대기 실행. 시작하지 않는다.
  expiredQueued: string[];
  // 점유 관측이 남아 있어 다시 시작하면 안 되는 대기 실행.
  blockedQueued: string[];
  inputs: PendingInputs;
  budgets: { runId: string; budgetLeft: number }[];
}

export class RestoreOrderError extends Error {
  constructor(step: number, done: number) {
    super(`복원 ${step}단계는 ${step - 1}단계 뒤에만 부른다(끝난 단계: ${done})`);
    this.name = "RestoreOrderError";
  }
}

export class RestoreStepError extends Error {
  constructor(
    readonly step: number,
    readonly cause_: string,
  ) {
    super(`복원 ${step}단계 실패: ${cause_}`);
    this.name = "RestoreStepError";
  }
}

function isAuthorityStop(value: unknown): value is { generation: number; stopped: boolean } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const v = value as { generation?: unknown; stopped?: unknown };
  return keys.length === 2 && Number.isSafeInteger(v.generation) && (v.generation as number) >= 0 && typeof v.stopped === "boolean";
}

function slotKind(executorId: string): "worker" | "session" | undefined {
  const principal = parsePrincipal(executorId);
  if (principal?.kind === "worker_executor") return "worker";
  if (principal?.kind === "session_executor") return "session";
  return undefined;
}

// 이웃마다 기대하는 계약 판(D-65)을 가르는 종류. 복원기가 이웃의 이름으로 가른다: 현관(`front-door`)은 v2, 그 밖은 v1이다.
// 실행기는 v1 그대로이고, 관측 중계처럼 이름이 계약의 주체가 아닌 이웃도 v1을 기대한다(관측 중계의 계약은 아직 정하지 않았다).
// 응답 행이 밝힌 판으로 기대를 고르지 않는다: 그러면 현관이 v1이라고 답해도 v1 이웃으로 통과한다.
// v2는 후보다(README "계약 olive-control/v2"). 이 대조를 통과했다는 것은 v2로 실제 연결을 켜도 된다는 뜻이 아니다.
function isFrontDoor(peer: string): boolean {
  return parsePrincipal(peer)?.kind === "front_door";
}

const ACTIVE_REPORTED = (state: RunStatus["state"]) => !["finalized", "not_started", "not_known"].includes(state);
// 실행기가 아직 끝내지 않았다고 답한 상태. 장부에 종료 확인이 있는데 이 상태면 양쪽이 어긋난 것이다.
const RUNNING_REPORTED = (state: RunStatus["state"]) => ["preparing", "running", "stopping", "unknown_running"].includes(state);

// (실행기, 실행, 세대). 장부의 slot_holds가 줄 하나를 두는 열쇠다.
const holdKey = (seen: { executorId: string; runId: string; runGeneration: number }) => JSON.stringify([seen.executorId, seen.runId, seen.runGeneration]);

// 모은 항목 하나(넘침 포함)의 이름. 2단계 뒤에 다시 읽을 때 이미 판정한 항목만 남았으면 장부를 다시 읽지 않는다.
function earlierItems(earlier: readonly EarlierHello[]): string[] {
  return earlier.flatMap(({ executorId, runs, overflowed }) => [
    ...(overflowed ? [JSON.stringify([executorId, "overflowed"])] : []),
    ...runs.map((status) => JSON.stringify([executorId, status.run_id, status.run_generation, status.state])),
  ]);
}

// 앞서 모은 인사(EarlierHellosPort) 가운데 판정에 쓰는 항목을 observations에 더한다(D-178·D-179). 같은 (실행기, 실행, 세대)가 이미 있으면
// 그 관측에 합친다: 받은 상태 가운데 하나라도 활동 상태면 holds_slot 1이고, 나중 인사나 지금 인사가 덜 활동적이어도 낮추지 않는다.
// - 장부 밖 실행: outside_ledger. 어느 슬롯인지 모르거나 세대가 없으면 적을 수 없어 버리지 않고 그 실행기를 unresolved에 더한다(접수 보류).
// - 장부의 대기 실행을 안다고 한 항목(D-179·D-180): 지정 실행기가 아니거나 세대가 달라도 그 ID가 이미 쓰였다는 말이라, 지금 연결의 답일
//   때처럼 state, holds_slot 0으로 그 실행 ID의 시작만 막는다(작업자 슬롯은 막지 않는다). 답 줄은 접수가 열린 뒤에야 그 인사의 양성
//   관측을 적으므로, 이 줄이 없으면 5단계가 그 실행을 시작 후보로 낸다. 세대가 없으면 적을 수 없어 그 실행기를 unresolved에 더한다.
//   줄의 종류는 지금 연결의 답(step2의 observe)처럼 보고한 실행기의 슬롯이고, 실행기 꼴이 아니면 그 실행의 종류다. 함정: 실행의 종류로
//   적으면 같은 열쇠의 앞 줄(작업자 실행기가 세션 실행을 running으로 답해 작업자 슬롯을 막은 줄)이 세션 종류로 바뀌어, 장부가 차단은
//   이어 받아도 막던 작업자 슬롯이 열린다(D-181). 같은 열쇠의 활성 줄의 종류는 쓰기 전에 다시 맞춘다(Restorer의 #keepActiveKinds).
// 그 밖의 장부 안 실행의 옛 인사는 보지 않는다: 장부가 그 뒤의 종료 영수증을 받았을 수 있어 옛 running이 정리를 마친 실행의 슬롯을 막는다.
// 모은 것은 이웃 확인·전체 점유 개수·양성 관측·종료 대상·다시 묻기에 넣지 않는다(지금 연결의 답만 그 판정의 근거다).
function addEarlier(earlier: readonly EarlierHello[], byId: ReadonlyMap<string, Run>, observations: SlotHoldObservation[], unresolved: string[]): void {
  const observed = new Map<string, number>();
  observations.forEach((seen, at) => observed.set(holdKey(seen), at));
  const unresolve = (executorId: string) => {
    if (!unresolved.includes(executorId)) unresolved.push(executorId);
  };
  for (const { executorId, runs: reported, overflowed } of earlier) {
    if (overflowed) unresolve(executorId);
    const kind = slotKind(executorId);
    for (const status of reported) {
      if (status.state === "not_known") continue;
      const generation = status.run_generation;
      const known = byId.get(status.run_id);
      let seen: SlotHoldObservation;
      if (known === undefined) {
        if (kind === undefined || generation === null) {
          unresolve(executorId);
          continue;
        }
        seen = { executorId, runId: status.run_id, kind, runGeneration: generation, holdsSlot: ACTIVE_REPORTED(status.state), why: "outside_ledger" };
      } else if (known.state === "queued") {
        if (generation === null) {
          unresolve(executorId);
          continue;
        }
        seen = { executorId, runId: known.runId, kind: kind ?? known.kind, runGeneration: generation, holdsSlot: false, why: "state" };
      } else continue;
      const key = holdKey(seen);
      const at = observed.get(key);
      const before = at === undefined ? undefined : observations[at];
      if (at === undefined || before === undefined) {
        observed.set(key, observations.length);
        observations.push(seen);
      } else if (seen.holdsSlot && !before.holdsSlot) observations[at] = { ...before, holdsSlot: true };
    }
  }
}

export class Restorer {
  #done = 0;
  #running = false;
  // 이 복원기가 1단계에서 연 복원 시도.
  #attempt: RestoreAttempt | null = null;
  // 5단계가 쓰는 2단계의 판정. 돌려준 값과 따로 둔다.
  #step2: Step2 | null = null;
  // 2단계가 모았지만 아직 적지 못한 양성 관측. 다음 2단계 시도가 새 답의 것보다 먼저 적는다: 다시 물은 답이 그 실행을 빼먹어도
  // "안다고 한 적이 있다"를 잃지 않게 한다. 메모리에만 있어 이 복원기를 버리거나 프로세스가 다시 뜨면 사라진다(ledger.md "실행기의 답").
  #unsavedSightings: RunSightingObservation[] = [];
  // 2단계 뒤 모은 인사를 다시 읽어 적을 때 쓰는 것(D-179·D-181). 2단계가 끝날 때마다 새로 정한다.
  // 열쇠(holdKey)마다 이번 복원이 적은 줄이 슬롯을 막는가. 같은 열쇠를 같은 이상으로 다시 적지 않는다(다시 적으면 관측 번호만 바뀐다).
  #earlierWritten = new Map<string, boolean>();
  // 이미 판정한 모은 항목(earlierItems). 새 항목이 없으면 장부를 다시 읽지 않는다.
  #earlierJudged = new Set<string>();
  // 2단계 뒤에 읽은 몫에서 접수를 보류하게 된 실행기(넘침, 적을 수 없는 장부 밖 실행). 5단계가 닫는다.
  #earlierUnresolved: string[] = [];
  readonly #requiredPeers: readonly string[];
  readonly #requiredExecutors: readonly string[];

  constructor(
    private readonly ledger: Ledger,
    private readonly ports: RestorePorts,
    private readonly clock: () => number,
    options: RestoreOptions,
  ) {
    const peers = options.requiredPeers;
    if (!Array.isArray(peers) || peers.length === 0 || new Set(peers).size !== peers.length || peers.some((p) => typeof p !== "string" || p === "")) {
      throw new TypeError("requiredPeers: 겹치지 않는 이웃 이름이 하나 이상 있어야 한다");
    }
    this.#requiredPeers = [...peers];
    this.#requiredExecutors = peers.filter((peer) => slotKind(peer) !== undefined);
  }

  // 감독이 VerifyContext.stopGeneration으로 쓰는 값. 이 복원기의 시도가 지금의 시도이고 1단계를 마쳤을 때만 세대를 낸다.
  // 장부가 한 번 실패했으면(더 새로운 정지를 저장하지 못했을 수 있다) 다시 열어 복원할 때까지 null이라 맞춤 답과 모든 발급이 닫힌다.
  stopGeneration(): number | null {
    return this.#done < 1 ? null : this.ledger.syncStopGeneration(this.#attempt);
  }

  // 새 접수·새 실행·자격 발급을 지금 열어도 되는가. 이 복원기가 낸 허가가 살아 있고 지금의 장부가 건강하고 정지가 아닐 때만 true다.
  intakeOpen(): boolean {
    return this.#done === 5 && this.#attempt !== null && this.ledger.intakeOpen(this.#attempt);
  }

  // 감독 관리 통로의 상태 조회(Ledger.peekStatus). 접수 판정은 intakeOpen과 같은 조건이되, 읽기가 실패해도 장부를 고장으로 표시하지 않는다.
  statusView(cap: number): Read<StatusPeek> {
    return this.ledger.peekStatus(cap, this.#done === 5 ? this.#attempt : null);
  }

  // 단계 완료를 확정하는 곳은 여기 하나다. 결과는 fn이 끝난 뒤 같은 동기 구간에서 #done과 함께 게시하고, 호출자에게는 복사본을 준다.
  // fn이 값을 바로 돌려주면 기다리지 않으므로 완료 표시까지 호출한 그 동기 구간 안에서 끝난다.
  async #step<T>(step: number, fn: () => Promise<T> | T, publish: (result: T) => void = () => {}): Promise<T> {
    if (this.#running || this.#done !== step - 1) throw new RestoreOrderError(step, this.#done);
    this.#running = true;
    try {
      const pending = fn();
      const result = pending instanceof Promise ? await pending : pending;
      publish(structuredClone(result));
      this.#done = step;
      return structuredClone(result);
    } finally {
      this.#running = false;
    }
  }

  // 더 새로운 복원 시도가 시작됐거나 사본 대조가 끝나 이 시도가 끝났으면 늦은 응답으로 장부를 바꾸지 않는다.
  #requireCurrent(step: number): RestoreAttempt {
    const attempt = this.#attempt;
    if (attempt === null || !this.ledger.isCurrentRestore(attempt)) throw new RestoreStepError(step, "이 복원 시도는 더는 지금의 시도가 아니다");
    return attempt;
  }

  // 1. 복원 시도를 열고(앞 시도의 허가가 끝난다) 권위 기록을 받아 장부와 한 트랜잭션에서 합친다(같은 세대는 정지가 이긴다).
  // 장부를 읽지 못하거나 권위 기록을 모르면 실패하고 null을 유지한다.
  step1(): Promise<Step1> {
    return this.#step(1, async () => {
      this.#attempt = this.ledger.beginRestore(RESTORE_KEY);
      const read = this.ledger.readStop();
      if (!read.known) throw new RestoreStepError(1, `장부의 정지 기록을 읽지 못함(${read.reason})`);
      let authority: unknown;
      try {
        authority = await this.ports.stopAuthority.latestStop();
      } catch (error) {
        throw new RestoreStepError(1, `권위 정지 기록을 모름(${String(error)})`);
      }
      const attempt = this.#requireCurrent(1);
      if (authority !== null && !isAuthorityStop(authority)) throw new RestoreStepError(1, "권위 정지 기록의 꼴이 맞지 않음(모름으로 본다)");
      const merged = this.ledger.mergeStop(authority, this.clock());
      if (!merged.ok) throw new RestoreStepError(1, `정지 세대를 적지 못함(${merged.reason})`);
      this.ledger.pinRestore(RESTORE_KEY, attempt);
      return { stopGeneration: merged.record.generation, stopped: merged.record.stopped, source: merged.source };
    });
  }

  // 2. 이웃마다 그 이웃의 계약 판과 정책을 맞추고 장부의 실행과 실행기의 점유를 실행 ID·세대·지정 실행기·양쪽 상태로 대조한다.
  // 장부 밖 실행은 종료 대상이고 장부에 실행으로 올리지 않는다. 남긴 관측은 그 실행 ID의 시작을 영영 막고, 활동 중이면 그 종류의 슬롯도 막는다.
  // 관측으로 남기지 않는 불일치: 이미 시작한 실행 줄이 슬롯을 쥔 채 끝났다고 답한 경우와 끝난 상태끼리 이름만 다른 경우다(장부의 줄이 이미 막는다).
  step2(): Promise<Step2> {
    return this.#step(
      2,
      async () => {
        let contracts: PeerContractAnswer[];
        let occupancy: OccupancyAnswer[];
        try {
          contracts = await this.ports.peers.contracts();
          occupancy = await this.ports.occupancy.occupancy();
        } catch (error) {
          throw new RestoreStepError(2, `이웃의 판이나 점유를 모름(${String(error)})`);
        }
        const receivedAt = this.clock();
        this.#requireCurrent(2);
        const runs = this.ledger.listRuns();
        if (!runs.known) throw new RestoreStepError(2, `장부의 실행을 읽지 못함(${runs.reason})`);
        const byId = new Map(runs.value.map((run) => [run.runId, run]));
        // 앞서 모은 인사는 마지막 await 뒤에 읽는다: 현관·연결 표를 기다리는 동안 받은 인사까지 든다.
        let earlier: EarlierHello[];
        try {
          earlier = this.ports.earlier?.hellos() ?? [];
        } catch (error) {
          throw new RestoreStepError(2, `앞서 모은 인사를 모름(${String(error)})`);
        }
        const out: Step2 = {
          terminate: [],
          occupancyMismatches: [],
          holds: [],
          unresolvedExecutors: [],
          occupancyUnconfirmed: [],
          recheck: [],
          contractMismatches: [],
          policyMismatches: [],
          missingPeers: [],
          duplicatePeers: [],
        };

        const seen = new Map<string, number>();
        // 기대 집합 밖의 이웃 행도 판과 정책을 대조한다(어긋나면 닫는다). 누락·중복은 기대 집합의 이웃만 센다.
        for (const answer of contracts) {
          seen.set(answer.peer, (seen.get(answer.peer) ?? 0) + 1);
          const frontDoor = isFrontDoor(answer.peer);
          if (answer.contract !== (frontDoor ? CONTRACT_V2 : CONTRACT_V1)) out.contractMismatches.push({ peer: answer.peer, contract: answer.contract });
          // 정책(D-72): 현관 행은 맞음을 밝혀야 하고 칸이 없으면 모름이다. 다른 이웃은 칸을 실었을 때만 본다. 실행기 v1의 정책
          // revision은 이 행이 아니라 hello에서 배정이 대조한다(src/supervisor/roles/assign.ts의 policy_revision_mismatch).
          const policy = answer.policy;
          if (policy !== "match" && (frontDoor || policy !== undefined)) {
            out.policyMismatches.push({ peer: answer.peer, policy: policy === "mismatch" ? "mismatch" : "unknown" });
          }
        }
        for (const peer of this.#requiredPeers) {
          const n = seen.get(peer) ?? 0;
          if (n === 0) out.missingPeers.push(peer);
          if (n > 1) out.duplicatePeers.push(peer);
        }

        const fullAnswers = new Map<string, number>();
        for (const answer of occupancy) if (answer.coverage === "full") fullAnswers.set(answer.executorId, (fullAnswers.get(answer.executorId) ?? 0) + 1);
        for (const executor of this.#requiredExecutors) if (fullAnswers.get(executor) !== 1) out.occupancyUnconfirmed.push(executor);

        const observations: SlotHoldObservation[] = [];
        const sightings: RunSightingObservation[] = [];
        // 인사 뒤 같은 연결에서 장부가 처음 받은 종료·정리 영수증(D-179·D-181). 장부 줄을 읽은 이 동기 구간에서 읽어야 그 줄을 옮긴 영수증이
        // 빠지지 않는다(OccupancyAnswer.connection의 함정).
        const receiptsAfter = (connection: number | undefined, runId: string, generation: number): ReadonlySet<string> => {
          if (connection === undefined) return new Set();
          try {
            return new Set(this.ports.earlier?.receiptsAfter?.(connection, runId, generation) ?? []);
          } catch (error) {
            throw new RestoreStepError(2, `인사 뒤 영수증을 모름(${String(error)})`);
          }
        };
        for (const { executorId, coverage, runs: reported, connection } of occupancy) {
          const kind = slotKind(executorId);
          for (const status of reported) {
            if (status.state === "not_known") continue;
            const active = ACTIVE_REPORTED(status.state);
            if (kind === undefined && active && !out.unresolvedExecutors.includes(executorId)) out.unresolvedExecutors.push(executorId);
            const generation = status.run_generation;
            // 계약은 not_known 밖의 상태에 세대를 요구한다. 세대가 없으면 어느 관측인지 가를 수 없어 접수를 보류한다.
            if (generation === null) {
              if (!out.unresolvedExecutors.includes(executorId)) out.unresolvedExecutors.push(executorId);
              continue;
            }
            const known = byId.get(status.run_id);
            const observe = (why: SlotHoldObservation["why"]) => {
              const slot = kind ?? known?.kind;
              if (slot !== undefined) observations.push({ executorId, runId: status.run_id, kind: slot, runGeneration: generation, holdsSlot: active && kind !== undefined, why });
            };
            if (known === undefined) {
              out.terminate.push({ executorId, runId: status.run_id, runGeneration: generation, why: "outside_ledger" });
              // 끝났다는 답도 이 ID가 이미 쓰였다는 사실이다. 어느 슬롯인지 몰라 적지 못하면 접수를 보류한다.
              if (kind === undefined && !out.unresolvedExecutors.includes(executorId)) out.unresolvedExecutors.push(executorId);
              observe("outside_ledger");
              continue;
            }
            // 대기 줄은 아직 지시를 내지 않은 실행이다. 어느 실행기든 이 ID를 안다고 답하면 끝났다는 답이어도 다시 시작 후보가 되지 않는다.
            const queued = known.state === "queued";
            if (known.executorId !== executorId) {
              out.occupancyMismatches.push({ executorId, runId: known.runId, why: "executor" });
              if (active || queued) observe("executor");
              continue;
            }
            if (known.runGeneration !== generation) {
              out.occupancyMismatches.push({ executorId, runId: known.runId, why: "generation" });
              if (active || queued) observe("generation");
              continue;
            }
            // 지정 실행기가 같은 세대로 이 실행을 안다고 답했다: 운영 중의 답과 같은 표에 첫 관측으로 남긴다(아래 판정과 무관하다).
            // 칸을 복사해 붙든다: 포트가 같은 객체를 다음 답에 다시 쓰면 다시 적을 때 다른 실행의 답이 된다.
            // 받은 시각도 함께 붙들어, 다시 적어도 received_at은 처음 받은 때다.
            sightings.push({ executorId, coverage, status: { ...status }, receivedAt });
            // 이 인사 뒤 같은 연결에서 장부가 처음 받은 영수증이 이 줄의 종료·정리 증거면 인사 항목이 낡았다(D-179). 영수증이 옮긴 뒤의
            // 장부 상태와 견주면 정리를 마친 실행의 슬롯을 다시 막는다. 대기 줄은 종료·정리 증거가 없어 여기 들지 않는다.
            if (known.stopReceiptId !== null || known.cleanedReceiptId !== null) {
              const after = receiptsAfter(coverage === "full" ? connection : undefined, known.runId, generation);
              if ((known.stopReceiptId !== null && after.has(known.stopReceiptId)) || (known.cleanedReceiptId !== null && after.has(known.cleanedReceiptId))) continue;
            }
            if (queued) {
              out.occupancyMismatches.push({ executorId, runId: known.runId, why: "state" });
              observe("state");
            } else if (TERMINAL.includes(known.state)) {
              // 장부에서는 끝났는데 실행기가 아직 쥐고 있다고 하는 실행도 닫는다. 장부의 상태는 바꾸지 않는다.
              if (active) {
                out.terminate.push({ executorId, runId: known.runId, runGeneration: known.runGeneration, why: "ended_in_ledger" });
                observe("ended_in_ledger");
              } else if (known.state !== status.state) {
                out.occupancyMismatches.push({ executorId, runId: known.runId, why: "state" });
              }
            } else if (known.stopReceiptId !== null && RUNNING_REPORTED(status.state)) {
              // 종료 확인이 있는데 실행기는 돌고 있다고 답한다. 슬롯을 막고 3단계에서 다시 묻는다.
              out.occupancyMismatches.push({ executorId, runId: known.runId, why: "state" });
              out.recheck.push(known.runId);
              observe("state");
            } else if (known.stopReceiptId === null && !active) {
              // 장부는 진행 중인데 실행기는 끝났다고 답한다. 종료 증명이 아니므로 3단계가 unknown_running으로 슬롯을 쥔 채 묻는다.
              out.occupancyMismatches.push({ executorId, runId: known.runId, why: "state" });
            }
          }
        }
        // 앞서 모은 인사(D-178·D-179). 지금 답의 관측과 같은 열쇠면 그 관측에 합친다.
        addEarlier(earlier, byId, observations, out.unresolvedExecutors);
        // 앞 시도에서 적지 못한 것을 먼저 둔다. 같은 (실행, 실행기, 세대)면 앞의 것이 첫 관측이다(#sight는 있는 줄을 덮지 않는다).
        // 점유 차단보다 먼저 붙들어, 차단 쓰기가 실패해도 이번에 받은 관측을 잃지 않는다.
        // 실패가 거듭돼도 목록이 자라지 않게 같은 열쇠는 하나만 둔다.
        const keys = new Set<string>();
        const pending = [...this.#unsavedSightings, ...sightings].filter((seen) => {
          const key = JSON.stringify([seen.status.run_id, seen.executorId, seen.status.run_generation]);
          if (keys.has(key)) return false;
          keys.add(key);
          return true;
        });
        this.#unsavedSightings = pending;
        if (observations.length > 0) {
          const written = this.ledger.holdSlots(RESTORE_KEY, this.#keepActiveKinds(2, observations), this.clock());
          if (!written.ok) throw new RestoreStepError(2, `점유 차단을 적지 못함(${written.reason})`);
          out.holds = written.holds;
        }
        // 관측을 잃으면 뒤의 자동 해제(D-90)가 실행기가 안다고 했던 실행의 자리를 풀 수 있어, 적지 못하면 이 단계를 실패로 끝낸다.
        if (pending.length > 0) {
          const sighted = this.ledger.recordRunSightings(RESTORE_KEY, pending);
          if (!sighted.ok) throw new RestoreStepError(2, `양성 관측을 적지 못함(${sighted.reason})`);
        }
        this.#unsavedSightings = [];
        this.#earlierWritten = new Map(out.holds.map((hold) => [holdKey(hold), hold.holdsSlot]));
        this.#earlierJudged = new Set(earlierItems(earlier));
        this.#earlierUnresolved = [];
        return out;
      },
      (result) => {
        this.#step2 = result;
      },
    );
  }

  // 3. 진행 중이던 실행은 상태를 묻는 대상이다. 다시 실행하지 않는다. 증명되지 않으면 unknown_running으로 슬롯을 막는다.
  // 종료 확인이 이미 장부에 있는 실행(checking)은 결과 검사를 이어 간다.
  step3(): Promise<Step3> {
    return this.#step(3, () => {
      this.#requireCurrent(3);
      const lost = this.ledger.markLost(this.clock());
      if (!lost.ok) throw new RestoreStepError(3, `진행 중 실행을 unknown_running으로 적지 못함(${lost.reason})`);
      const open = this.ledger.openRuns();
      const reports = this.ledger.pendingReports();
      if (!open.known || !reports.known) throw new RestoreStepError(3, "장부의 실행이나 보고를 읽지 못함");
      const holding = open.value.filter((run) => !SLOT_FREE.includes(run.state));
      const recheck = new Set(this.#step2?.recheck ?? []);
      const byExecutor = new Map<string, string[]>();
      for (const run of holding) {
        if (run.stopReceiptId !== null && !recheck.has(run.runId)) continue;
        byExecutor.set(run.executorId, [...(byExecutor.get(run.executorId) ?? []), run.runId]);
      }
      const statusQueries: Step3["statusQueries"] = [];
      for (const [executorId, runIds] of byExecutor) {
        for (const query of queriesAfterReconnect(runIds)) statusQueries.push({ executorId, runIds: query.run_ids });
      }
      return {
        statusQueries,
        markedUnknown: lost.runIds,
        resumeChecks: holding.filter((run) => run.state === "checking").map((run) => run.runId),
        pendingReports: reports.value,
        blocking: holding.map((run) => ({ runId: run.runId, state: run.state })),
      };
    });
  }

  // 4. 확정되지 않은 게시는 현관에 작업 ID로 묻는다. 시간 초과·모름은 unknown으로 남는다.
  step4(): Promise<Step4> {
    return this.#step(4, async () => {
      this.#requireCurrent(4);
      const all = this.ledger.publications();
      if (!all.known) throw new RestoreStepError(4, `게시 연결을 읽지 못함(${all.reason})`);
      const out: Step4 = { confirmed: [], pending: [], unknown: [] };
      for (const publication of all.value.filter((p) => p.state !== "confirmed")) {
        let answer: { kind: "confirmed"; outcome: "posted" | "not_posted" } | { kind: "pending" } | { kind: "unknown" };
        try {
          answer = await this.ports.publications.lookup(publication.frontJobId);
        } catch {
          answer = { kind: "unknown" };
        }
        this.#requireCurrent(4);
        // 이미 unknown인 것을 현관이 "대기"라고 답해도 pending으로 적는다(현관이 그 작업을 안다는 뜻이다).
        const written = this.ledger.settlePublication(publication.frontJobId, answer, this.clock());
        if (!written.ok) throw new RestoreStepError(4, `게시 결과를 적지 못함(${written.reason})`);
        out[answer.kind].push(publication.frontJobId);
      }
      return out;
    });
  }

  // 슬롯을 막지 않는 관측(실행 ID만 막는 줄)은 같은 열쇠의 활성 관측의 종류를 바꾸지 않는다(D-181). 장부는 같은 열쇠의 줄을 새 번호로
  // 바꿔 적으며 차단(holds_slot)은 이어 받지만 종류는 새 관측의 것을 쓰므로, 다른 종류로 적으면 막던 슬롯이 열리고 다른 슬롯이 막힌다.
  // 그런 관측이 없으면 장부를 읽지 않는다. 읽지 못하면 그 단계가 실패한다.
  #keepActiveKinds(step: number, observations: SlotHoldObservation[]): SlotHoldObservation[] {
    if (observations.every((seen) => seen.holdsSlot)) return observations;
    const active = this.ledger.slotHolds();
    if (!active.known) throw new RestoreStepError(step, `점유 차단을 읽지 못함(${active.reason})`);
    const kinds = new Map(active.value.map((hold) => [holdKey(hold), hold.kind]));
    return observations.map((seen) => {
      const kind = seen.holdsSlot ? undefined : kinds.get(holdKey(seen));
      return kind === undefined || kind === seen.kind ? seen : { ...seen, kind };
    });
  }

  // 앞서 모은 인사를 다시 읽어 2단계(와 앞의 다시 읽기)가 적은 것 밖의 관측만 적는다(D-179·D-181). 2단계는 모은 것을 장부의 실행 목록 뒤에
  // 한 번 읽지만, 조립은 2단계를 받아들이는 동기 구간까지 모은다(boot.ts의 stage). 그 사이에 받은 인사를 여기서 책임진다. 같은 열쇠를
  // 같은 이상으로 적었으면 다시 적지 않는다. 새로 받은 항목이 없으면 장부를 읽지 않는다. 읽거나 적지 못하면 RestoreStepError(step)를 던지고,
  // 다시 부르면 같은 것을 다시 본다. 접수를 보류할 실행기(넘침, 적을 수 없는 장부 밖 실행)는 #earlierUnresolved에 모은다.
  #settleEarlier(step: number): void {
    let earlier: EarlierHello[];
    try {
      earlier = this.ports.earlier?.hellos() ?? [];
    } catch (error) {
      throw new RestoreStepError(step, `앞서 모은 인사를 모름(${String(error)})`);
    }
    const fresh = earlierItems(earlier).filter((item) => !this.#earlierJudged.has(item));
    if (fresh.length === 0) return;
    const runs = this.ledger.listRuns();
    if (!runs.known) throw new RestoreStepError(step, `장부의 실행을 읽지 못함(${runs.reason})`);
    const observations: SlotHoldObservation[] = [];
    const unresolved: string[] = [];
    addEarlier(earlier, new Map(runs.value.map((run) => [run.runId, run])), observations, unresolved);
    const late = observations.filter((seen) => {
      const before = this.#earlierWritten.get(holdKey(seen));
      return before === undefined || (seen.holdsSlot && !before);
    });
    if (late.length > 0) {
      const held = this.ledger.holdSlots(RESTORE_KEY, this.#keepActiveKinds(step, late), this.clock());
      if (!held.ok) throw new RestoreStepError(step, `점유 차단을 적지 못함(${held.reason})`);
      for (const hold of held.holds) this.#earlierWritten.set(holdKey(hold), hold.holdsSlot);
    }
    for (const executorId of unresolved) if (!this.#earlierUnresolved.includes(executorId)) this.#earlierUnresolved.push(executorId);
    for (const item of fresh) this.#earlierJudged.add(item);
  }

  // 2단계를 받아들이는 동기 구간에서 부른다(D-181, boot.ts의 kickRestore). 2단계가 모은 것을 읽은 뒤 받은 몫(장부 밖 관측·대기 실행 ID
  // 막기·넘침)을 지금 적는다: 받아들이면 모으기가 닫히므로, 그 뒤 5단계 전에 멈춰 다시 떠도 받아들이기 전에 받은 인사가 장부에 남는다.
  // 적지 못하면(장부 읽기·쓰기 실패, 이 시도가 지금의 시도가 아님) 2단계를 끝나지 않은 것으로 되돌리고 false다. 부르는 쪽은 2단계를
  // 받아들이지 않고(모으기도 닫지 않는다) 다음에 2단계를 처음부터 다시 부른다. 2단계 안의 쓰기가 실패했을 때와 같은 다시 부르기다.
  settleStep2(): boolean {
    if (this.#running || this.#done !== 2) throw new RestoreOrderError(3, this.#done);
    try {
      this.#requireCurrent(2);
      this.#settleEarlier(2);
      return true;
    } catch (error) {
      if (!(error instanceof RestoreStepError)) throw error;
      this.#done = 1;
      this.#step2 = null;
      return false;
    }
  }

  // 5. 예산·일시 중지·대기열·입력을 복원하고, 정지 상태가 아니고 앞 단계가 모두 맞을 때만 장부의 접수 허가를 낸다.
  // 이 본문에는 await가 없다: 판정, 허가, 완료 표시, 반환값이 한 동기 구간에서 정해진다.
  // 예외(ledger.md): 장부 안의 unknown_running·cleanup_pending, 점유 차단, 게시 모름은 접수를 닫지 않고 그 자리만 막는다.
  step5(): Promise<Step5> {
    return this.#step(5, () => {
      const attempt = this.#requireCurrent(5);
      const step2 = this.#step2;
      if (step2 === null) throw new RestoreStepError(5, "2단계의 판정이 없음");
      // 대기열을 읽기 전에 적는다: 모은 인사가 막는 대기 실행이 시작 후보에 들지 않게. 조립은 2단계를 받아들일 때 이미 적었으므로(settleStep2)
      // 여기서는 새 항목이 없어 장부를 읽지 않는다. 복원기만 쓰는 쪽이 2단계 뒤에 받은 몫은 여기서 적는다.
      this.#settleEarlier(5);
      const lateUnresolved = this.#earlierUnresolved;
      const stop = this.ledger.readStop();
      const pause = this.ledger.readPause();
      const view = this.ledger.queueView();
      const origin = this.ledger.snapshotOrigin();
      if (!stop.known || !pause.known || !view.known || !origin.known) throw new RestoreStepError(5, "장부를 읽지 못함");
      const closedBecause: ClosedBecause[] = [];
      if (origin.value?.held === true) closedBecause.push("snapshot_hold");
      if (stop.value === null) closedBecause.push("stop_unknown");
      else if (stop.value.stopped) closedBecause.push("stopped");
      if (step2.contractMismatches.length > 0) closedBecause.push("contract_mismatch");
      if (step2.policyMismatches.length > 0) closedBecause.push("policy_mismatch");
      if (step2.missingPeers.length > 0 || step2.duplicatePeers.length > 0) closedBecause.push("peer_unconfirmed");
      if (step2.unresolvedExecutors.length > 0 || lateUnresolved.length > 0) closedBecause.push("occupancy_unresolved");
      if (step2.occupancyUnconfirmed.length > 0) closedBecause.push("occupancy_unconfirmed");
      if (!this.ledger.health().writable) closedBecause.push("ledger_unwritable");
      // 1단계 뒤에 정지가 바뀌었다 풀렸으면 앞서 모은 대조로는 열지 않는다. 새 시도가 처음부터 다시 대조한다.
      const granted = closedBecause.length === 0 && this.ledger.grantIntake(RESTORE_KEY, attempt);
      if (closedBecause.length === 0 && !granted) closedBecause.push(this.ledger.health().writable ? "stop_changed" : "ledger_unwritable");
      const queued = view.value.runs.filter((run) => run.state === "queued");
      const barred = (...bars: (typeof queued)[number]["startBar"][]) => queued.filter((run) => bars.includes(run.startBar)).map((run) => run.runId);
      return {
        intakeMayOpen: granted,
        closedBecause,
        snapshotOrigin: origin.value,
        diagnosisPausedUntil: pause.value,
        queued: barred(null),
        staleQueued: barred("run_generation_stale"),
        cancelledQueued: barred("input_cancelled"),
        expiredQueued: barred("input_expired", "deadline_passed"),
        blockedQueued: barred("run_blocked"),
        inputs: view.value.inputs,
        budgets: view.value.runs.map((run) => ({ runId: run.runId, budgetLeft: run.budgetLeft })),
      };
    });
  }
}
