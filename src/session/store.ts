// 세션 실행기의 지속 상태 저장소(파일). 파드가 다시 떠도 남는 볼륨의 폴더 하나(OLIVE_STORE_DIR)를 이 실행기만 쓴다(replicas 1).
//
// 작업자 실행기와 함께 바뀌어야 하는 규칙은 사본을 두지 않는다. 저장소 ID·정지 세대·nonce·장부 보류 표식은 같은 폴더에 연
// ExecutorStore(base)가 그대로 맡고, 파일 쓰기의 내구성(임시 파일 → fsync → rename → 폴더 fsync)은 store.ts의 writeDurable을 쓴다.
// base의 runs/·outbox/는 세션 실행기에서 비어 있다. 세션 쪽 사실은 session.json 한 파일에 둔다:
//   rule       이 파드의 규칙 확인(D-51): 파드 UID, 첫 세대 표식의 digest, 결과(null이면 전체 재시작을 기다리는 중), 낸 보고 ID
//   runs       session_start를 접수했거나 session_stop을 받은 실행(이 저장소가 몰랐던 실행 포함, I7): 실행 ID, 실행 세대, 받은 정지 요청,
//              낸 인수 영수증 ID, 접수한 시작(요청·본문 digest·접수한 세대·자격 지문·접수·시작 영수증 ID·깨짐 보고 ID). 자격 값은 없다.
//   takeovers  인수 영수증을 낸 세대(표식 digest). 한 세대에 인수는 하나다: 그 세대의 시작 허가는 인수 하나에만 실린다.
//   inputs     본체에 넣었거나 넣으려 한 세션 입력(input_job_id, 실행 ID, 만료, 넣은 세대의 표식 digest). 원문은 없다.
//              넣지 않고 답할 수 없다는 글로 답한 입력도 여기 있다(input.ts의 putOff).
//              넣기 전에 적고, hc가 넣지 않았다고 답했을 때만 지운다. 그래서 같은 input_job_id는 많아야 한 번 넣는다(제어가 다시 떠도).
//   outbox     낸 영수증·보고(순번, 동작, 머리의 실행 세대, 본문, 받음 확인). receipt_input은 세션 입출력 판의 동작이고 나머지는 v1이다.
//
// 실패한 턴 때문에 세션을 새로 연 기록(reopens)은 session-reopens.json에 따로 둔다. session.json은 모르는 칸이 있으면 store_corrupt라, 거기에
// 칸을 더하면 그 칸을 모르는 판으로 이미지를 되돌렸을 때 실행기가 뜨지 못한다. 이 파일은 읽지 못해도 기동을 막지 않는다.
// 감독에 내는 턴의 끝(report_hook_event)도 같은 이유로 outbox에 넣지 않고 session-turn-reports.json에 따로 둔다: 모르는 동작이 있는 outbox도
// store_corrupt다. 받음 확인이 온 보고는 그 파일에서 지운다(다시 낼 지시가 없다). openTurnReports를 부르지 않으면 이 파일을 읽지도 쓰지도 않는다.
//
// commit은 이 파일을 통째로 다시 쓴다. 그래서 실행 기록과 그 사건은 함께 적히거나 함께 적히지 않는다. 적지 못하면 메모리도 바꾸지 않고
// false를 돌려준다(부르는 쪽은 그 사건을 보내지 않는다). 쓰기는 한 줄로 차례로 한다.
// ack는 다시 보내기를 멈추는 표시일 뿐 기록을 지우지 않는다: 같은 지시가 다시 오면 같은 영수증을 낸다(작업자 저장소와 같은 규칙).
// 본문은 적기 전과 읽을 때 모두 계약 파서(ACTION_SPECS의 parse: receipt.ts·report.ts)를 지난다. 읽을 때 틀리면 store_corrupt(83)다.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ACTION_SPECS as SESSION_IO_SPECS } from "../contract/session-io/index.ts";
import { ACTION_SPECS, type InstructionAction, SESSION_STOP_REASONS, type STOP_FAILURE_ERRORS } from "../contract/v1/index.ts";
import { ExecutorStore, POD_UID, StoreError, type StoreOptions, writeDurable } from "../executor/store.ts";

export type SessionStopReason = (typeof SESSION_STOP_REASONS)[number];
export type RuleOutcome = "rule_present" | "rule_missing";
export type SessionEventAction = "receipt_accepted" | "receipt_started" | "receipt_session_takeover" | "report_rule_check" | "report_session_broken" | "report_hook_event" | "receipt_input";

export interface RuleState {
  readonly pod_uid: string;
  readonly first_marker_digest: string;
  readonly outcome: RuleOutcome | null;
  readonly report_id: string | null;
}

// 받은 session_stop 하나. marker_digest는 받은 때의 세대다. 그 세대가 지금 세대와 같으면 정지 뒤의 전체 재시작이 아직 일어나지 않았다.
export interface StopSeen {
  readonly request_id: string;
  readonly digest: string;
  readonly reason: SessionStopReason;
  readonly receipt_id: string;
  readonly marker_digest: string;
}

// 접수한 session_start 하나. marker_digest는 접수한 세대, credential_digest는 시작 봉투의 자격 지문이다(값이 아니다).
export interface StartSeen {
  readonly request_id: string;
  readonly digest: string;
  readonly marker_digest: string;
  readonly credential_digest: string;
  readonly receipt_id: string;
  readonly started_receipt_id: string | null;
  readonly broken_report_id: string | null;
}

export interface SessionRun {
  readonly run_id: string;
  readonly run_generation: number;
  readonly stops: readonly StopSeen[];
  readonly takeover_receipt_id: string | null;
  readonly start: StartSeen | null;
}

// 넣었거나 넣으려 한 세션 입력 하나. marker_digest는 넣은 세대다(설계 2.9의 세대별 만료 최솟값의 재료).
export interface InputSeen {
  readonly input_job_id: string;
  readonly run_id: string;
  readonly expires_at: number;
  readonly marker_digest: string;
}

export interface SessionEvent {
  readonly id: string;
  readonly seq: number;
  readonly action: SessionEventAction;
  // 실행에 묶이지 않는 보고(report_rule_check)는 null이고 머리의 run_generation은 0이다.
  readonly run_id: string | null;
  readonly run_generation: number;
  readonly body: Readonly<Record<string, unknown>>;
  readonly acked: boolean;
}

export type NewSessionEvent = Omit<SessionEvent, "seq" | "acked">;

// 실패한 턴 때문에 이어서 세션을 새로 연 횟수와 마지막으로 연 시각(벽시계 ms). 연 적이 없거나 모델이 턴을 마친 뒤면 둘 다 0이다.
export interface Reopens {
  readonly count: number;
  readonly last_at: number;
}

// 끝난 턴 하나. turn은 본체가 알린 식별자이고 모르면 null이다. error가 null이면 모델이 마친 턴이다.
export interface EndedTurn {
  readonly run_id: string;
  readonly turn: string | null;
  readonly error: (typeof STOP_FAILURE_ERRORS)[number] | null;
  readonly at: number;
}

// failed는 마지막으로 적은 끝이 실패인가이다. 세션이 바뀌어도 실패 뒤의 첫 성공을 알아보게 파일에 둔다.
interface TurnReportsDoc {
  readonly failed: boolean;
  readonly reports: readonly SessionEvent[];
}

interface SessionDoc {
  rule: RuleState | null;
  runs: SessionRun[];
  takeovers: string[];
  inputs: InputSeen[];
  outbox: SessionEvent[];
}

const FILE = "session.json";
const REOPENS_FILE = "session-reopens.json";
const TURN_REPORTS_FILE = "session-turn-reports.json";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const EMPTY: SessionDoc = { rule: null, runs: [], takeovers: [], inputs: [], outbox: [] };

const keysAre = (value: unknown, keys: readonly string[]) =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).sort().join() === [...keys].sort().join();
const isUuid = (value: unknown) => typeof value === "string" && UUID.test(value);
const isSha = (value: unknown) => typeof value === "string" && SHA256.test(value);
const isGeneration = (value: unknown, min: number) => Number.isSafeInteger(value) && (value as number) >= min;

const parseReceiptInput = (body: unknown) => SESSION_IO_SPECS.receipt_input.parse(body, "body", undefined as never) as Record<string, unknown>;

// 세 동작의 파서는 받는 맥락을 쓰지 않는다(actions.ts의 plain). 맥락을 쓰는 파서로 바뀌면 던지고, 아래 대조가 false가 되어 적지 않는다.
const parseBody = (action: Exclude<SessionEventAction, "receipt_input">, body: unknown) => ACTION_SPECS[action].parse(body, undefined as never) as Record<string, unknown>;

// session.json에 적는 사건 본문의 계약 대조(report_hook_event는 이 파일에 적지 않으므로 false다). 동작마다 그 동작의 파서를 지나고, 사건의 id·실행이 본문과 같아야 한다.
function checkEvent(event: NewSessionEvent): boolean {
  try {
    switch (event.action) {
      case "receipt_accepted": {
        const receipt = parseBody(event.action, event.body);
        const instructions: readonly InstructionAction[] = ["session_stop", "session_start"];
        return receipt.receipt_id === event.id && receipt.run_id === event.run_id && instructions.includes(receipt.instruction as InstructionAction) && event.run_generation >= 1;
      }
      case "receipt_started": {
        const receipt = parseBody(event.action, event.body);
        return receipt.receipt_id === event.id && receipt.run_id === event.run_id && event.run_generation >= 1;
      }
      case "report_session_broken": {
        const report = parseBody(event.action, event.body);
        return report.report_id === event.id && report.run_id === event.run_id && event.run_generation >= 1;
      }
      case "receipt_session_takeover": {
        const receipt = parseBody(event.action, event.body);
        return receipt.receipt_id === event.id && receipt.previous_run_id === event.run_id && event.run_generation >= 1;
      }
      case "report_rule_check": {
        const report = parseBody(event.action, event.body);
        return report.report_id === event.id && event.run_id === null && event.run_generation === 0;
      }
      case "receipt_input": {
        const receipt = parseReceiptInput(event.body);
        return receipt.receipt_id === event.id && receipt.run_id === event.run_id && event.run_generation >= 1;
      }
    }
  } catch {
    return false;
  }
  return false;
}

const EVENT_KEYS = ["id", "seq", "action", "run_id", "run_generation", "body", "acked"] as const;

function checkTurnReport(event: SessionEvent): boolean {
  try {
    const report = parseBody("report_hook_event", event.body);
    return (
      keysAre(event, EVENT_KEYS) &&
      event.action === "report_hook_event" &&
      event.acked === false &&
      isGeneration(event.seq, 1) &&
      isGeneration(event.run_generation, 1) &&
      report.report_id === event.id &&
      report.run_id === event.run_id
    );
  } catch {
    return false;
  }
}

// 읽지 못했거나 꼴이 틀리면 남은 보고를 버리고, 앞의 끝은 실패로 본다: 성공 하나를 더 보내는 쪽이 실패가 풀린 것을 빠뜨리는 쪽보다 낫다.
async function readTurnReports(path: string): Promise<TurnReportsDoc> {
  const unknown = { failed: true, reports: [] };
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as TurnReportsDoc;
    const ok =
      keysAre(value, ["failed", "reports"]) &&
      typeof value.failed === "boolean" &&
      Array.isArray(value.reports) &&
      value.reports.every(checkTurnReport) &&
      new Set(value.reports.map((event) => event.id)).size === value.reports.length;
    return ok ? value : unknown;
  } catch (error) {
    return (error as { code?: string } | null)?.code === "ENOENT" ? { failed: false, reports: [] } : unknown;
  }
}

function parseDoc(text: string): SessionDoc {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new StoreError("store_corrupt");
  }
  // inputs가 없는 파일은 입력을 받기 전에 적힌 기록이다. 빈 목록으로 읽는다.
  if (keysAre(value, ["rule", "runs", "takeovers", "outbox"])) (value as SessionDoc).inputs = [];
  const doc = value as SessionDoc;
  const rule = doc?.rule as RuleState | null | undefined;
  const ruleOk =
    rule === null ||
    (keysAre(rule, ["pod_uid", "first_marker_digest", "outcome", "report_id"]) &&
      typeof rule!.pod_uid === "string" &&
      POD_UID.test(rule!.pod_uid) &&
      isSha(rule!.first_marker_digest) &&
      (rule!.outcome === null ? rule!.report_id === null : ["rule_present", "rule_missing"].includes(rule!.outcome) && isUuid(rule!.report_id)));
  const stopOk = (stop: StopSeen) =>
    keysAre(stop, ["request_id", "digest", "reason", "receipt_id", "marker_digest"]) &&
    isUuid(stop.request_id) &&
    isSha(stop.digest) &&
    SESSION_STOP_REASONS.includes(stop.reason) &&
    isUuid(stop.receipt_id) &&
    isSha(stop.marker_digest);
  const startOk = (start: StartSeen) =>
    keysAre(start, ["request_id", "digest", "marker_digest", "credential_digest", "receipt_id", "started_receipt_id", "broken_report_id"]) &&
    isUuid(start.request_id) &&
    isSha(start.digest) &&
    isSha(start.marker_digest) &&
    isSha(start.credential_digest) &&
    isUuid(start.receipt_id) &&
    (start.started_receipt_id === null || isUuid(start.started_receipt_id)) &&
    (start.broken_report_id === null || isUuid(start.broken_report_id));
  const runOk = (run: SessionRun) =>
    keysAre(run, ["run_id", "run_generation", "stops", "takeover_receipt_id", "start"]) &&
    isUuid(run.run_id) &&
    isGeneration(run.run_generation, 1) &&
    Array.isArray(run.stops) &&
    (run.stops.length >= 1 || run.start !== null) &&
    run.stops.every(stopOk) &&
    (run.start === null || startOk(run.start)) &&
    (run.takeover_receipt_id === null || isUuid(run.takeover_receipt_id));
  const eventOk = (event: SessionEvent) =>
    keysAre(event, EVENT_KEYS) &&
    isGeneration(event.seq, 1) &&
    typeof event.acked === "boolean" &&
    isGeneration(event.run_generation, 0) &&
    checkEvent(event);
  const inputOk = (input: InputSeen) =>
    keysAre(input, ["input_job_id", "run_id", "expires_at", "marker_digest"]) &&
    isUuid(input.input_job_id) &&
    isUuid(input.run_id) &&
    isGeneration(input.expires_at, 1) &&
    isSha(input.marker_digest);
  const ok =
    keysAre(value, ["rule", "runs", "takeovers", "inputs", "outbox"]) &&
    ruleOk &&
    Array.isArray(doc.runs) &&
    doc.runs.every(runOk) &&
    new Set(doc.runs.map((run) => run.run_id)).size === doc.runs.length &&
    Array.isArray(doc.takeovers) &&
    doc.takeovers.every(isSha) &&
    Array.isArray(doc.inputs) &&
    doc.inputs.every(inputOk) &&
    new Set(doc.inputs.map((input) => input.input_job_id)).size === doc.inputs.length &&
    Array.isArray(doc.outbox) &&
    doc.outbox.every(eventOk) &&
    new Set(doc.outbox.map((event) => event.id)).size === doc.outbox.length;
  if (!ok) throw new StoreError("store_corrupt");
  return doc;
}

// 간격 표(failed-turns.ts의 REOPEN_DELAYS_MS)의 상한에 닿기에 넉넉한 횟수.
const UNKNOWN_REOPENS = 100;
// 없으면 연 적이 없다. 읽지 못했거나 꼴이 틀리면 방금 여러 번 연 것으로 본다: 모르는 채 처음 간격으로 두면 빠르게 되풀이될 수 있다.
async function readReopens(path: string, now: number): Promise<Reopens> {
  const unknown = { count: UNKNOWN_REOPENS, last_at: now };
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Reopens;
    return keysAre(value, ["count", "last_at"]) && isGeneration(value.count, 0) && isGeneration(value.last_at, 0) ? value : unknown;
  } catch (error) {
    return (error as { code?: string } | null)?.code === "ENOENT" ? { count: 0, last_at: 0 } : unknown;
  }
}

export class SessionStore {
  private queue: Promise<unknown> = Promise.resolve();
  // 감독에 낼 턴의 끝. null이면 켜지 않았다.
  private turns: TurnReportsDoc | null = null;

  private constructor(
    readonly base: ExecutorStore,
    private readonly path: string,
    private readonly turnsPath: string,
    private doc: SessionDoc,
    private readonly reopensPath: string,
    private reopened: Reopens,
    private readonly write: (path: string, data: string) => Promise<void>,
  ) {}

  // base를 먼저 연다(저장소 ID·정지 세대·nonce). session.json이 없으면 빈 기록이다. 읽지 못하면 store_unavailable, 꼴이 틀리면 store_corrupt다.
  static async open(dir: string, options: StoreOptions = {}): Promise<SessionStore> {
    const base = await ExecutorStore.open(dir, options);
    const path = join(dir, FILE);
    let text: string | null;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== "ENOENT") throw new StoreError("store_unavailable");
      text = null;
    }
    const doc = text === null ? structuredClone(EMPTY) : parseDoc(text);
    const reopensPath = join(dir, REOPENS_FILE);
    const reopened = await readReopens(reopensPath, (options.now ?? Date.now)());
    return new SessionStore(base, path, join(dir, TURN_REPORTS_FILE), doc, reopensPath, reopened, options.io?.writeDurable ?? writeDurable);
  }

  get storageId(): string {
    return this.base.storageId;
  }

  rule(): RuleState | null {
    return this.doc.rule === null ? null : { ...this.doc.rule };
  }

  runs(): SessionRun[] {
    return structuredClone(this.doc.runs);
  }

  run(runId: string): SessionRun | undefined {
    const run = this.doc.runs.find((r) => r.run_id === runId);
    return run === undefined ? undefined : structuredClone(run);
  }

  // 검증 맥락의 runGeneration. 접수했거나 정지를 받은 실행만 안다.
  runGeneration(runId: string): number | undefined {
    return this.doc.runs.find((r) => r.run_id === runId)?.run_generation;
  }

  tookOverIn(markerDigest: string): boolean {
    return this.doc.takeovers.includes(markerDigest);
  }

  event(id: string): SessionEvent | undefined {
    const event = this.doc.outbox.find((e) => e.id === id);
    return event === undefined ? undefined : structuredClone(event);
  }

  // 넣었거나 넣으려 한 입력(input_job_id로).
  input(inputJobId: string): InputSeen | undefined {
    const input = this.doc.inputs.find((i) => i.input_job_id === inputJobId);
    return input === undefined ? undefined : { ...input };
  }

  // 그 실행에 마지막으로 넣었거나 넣으려 한 입력의 input_job_id(tool_call의 처리 중 입력). 없으면 null이다.
  latestInput(runId: string): string | null {
    const inputs = this.doc.inputs.filter((i) => i.run_id === runId);
    return inputs.at(-1)?.input_job_id ?? null;
  }

  // 그 전달(input_id)에 낸 영수증.
  inputReceipt(inputId: string): SessionEvent | undefined {
    const event = this.doc.outbox.find((e) => e.action === "receipt_input" && e.body.input_id === inputId);
    return event === undefined ? undefined : structuredClone(event);
  }

  // 그 세대에 넣은 입력의 가장 이른 만료(설계 2.9·4.2). 없으면 null이다. 세션 폴더는 이 시각 전에 교체돼야 한다.
  earliestInputExpiry(markerDigest: string): number | null {
    const times = this.doc.inputs.filter((i) => i.marker_digest === markerDigest).map((i) => i.expires_at);
    return times.length === 0 ? null : Math.min(...times);
  }

  outboxAll(): SessionEvent[] {
    return structuredClone(this.doc.outbox);
  }

  // 이 저장소가 낸 규칙 확인의 재시작 표식 digest(rule_missing이면 null)와 시각. 자기가 낸 보고 본문만 읽는다.
  ruleChecks(): { restarted: string | null; checkedAt: number }[] {
    return this.doc.outbox
      .filter((event) => event.action === "report_rule_check")
      .map((event) => {
        const report = parseBody("report_rule_check", event.body);
        return { restarted: report.restarted_marker_digest as string | null, checkedAt: report.checked_at as number };
      });
  }

  // 다시 보낼 것: 받음 확인이 없는 사건(순번 차례)과 그 뒤에 아직 확인되지 않은 턴의 끝.
  unacked(): SessionEvent[] {
    return structuredClone([...this.doc.outbox.filter((event) => !event.acked), ...(this.turns?.reports ?? [])]);
  }

  // 지속 전이의 한 자리. change가 새 기록과 새 사건을 정하고, 사건은 순번을 받아 같은 파일에 함께 적힌다.
  // 계약에 맞지 않는 사건이 있으면 아무것도 적지 않고 false다. 파일에 적었을 때만 메모리를 바꾼다.
  // change가 "unchanged"를 돌려주면 파일을 쓰지 않고 true다(저장 실패가 아니다). 그렇게 정한 이유는 change를 넘긴 쪽이 안다.
  commit(change: (doc: SessionDoc) => { doc: SessionDoc; events?: readonly NewSessionEvent[] } | "unchanged"): Promise<boolean> {
    return this.serial(async () => {
      const changed = change(structuredClone(this.doc));
      if (changed === "unchanged") return true;
      const { doc, events = [] } = changed;
      if (!events.every(checkEvent)) return false;
      let seq = this.doc.outbox.reduce((max, event) => Math.max(max, event.seq), 0);
      const next: SessionDoc = { ...doc, outbox: [...doc.outbox, ...events.map((event) => ({ ...structuredClone(event), seq: ++seq, acked: false }))] };
      if (new Set(next.outbox.map((event) => event.id)).size !== next.outbox.length) return false;
      try {
        await this.write(this.path, JSON.stringify(next));
      } catch {
        return false;
      }
      this.doc = next;
      return true;
    });
  }

  // 받음 확인. 모르는 id는 건너뛴다. 표시를 적지 못해도 장애로 두지 않는다: 다시 뜬 뒤 한 번 더 보낼 뿐이다.
  async ack(ids: readonly string[]): Promise<boolean> {
    const [marked, dropped] = await Promise.all([
      this.commit((doc) => ({ doc: { ...doc, outbox: doc.outbox.map((event) => (ids.includes(event.id) ? { ...event, acked: true } : event)) } })),
      this.dropTurnReports(ids),
    ]);
    return marked && dropped;
  }

  // 턴의 끝을 감독에 내는 기록을 켠다. 앞서 확인받지 못한 보고를 이어받는다.
  async openTurnReports(): Promise<void> {
    this.turns = await readTurnReports(this.turnsPath);
  }

  // 끝난 턴 하나를 보고로 적는다. 실패는 늘, 성공은 앞의 끝이 실패일 때만 적는다. 적을 것이 없으면 "skipped", 적지 못했으면 "unsaved"다.
  // 계약의 두 식별자는 비울 수 없는 UUID다. 세션 실행기는 감독의 세션 ID도 Claude Code의 세션 ID도 받지 않으므로, 세션마다 하나인 실행 ID를
  // session_id에 싣는다. 턴의 식별자를 모르거나 UUID가 아니면 보고 자신의 ID를 prompt_id에 실어 어느 턴도 가리키지 않게 한다.
  recordTurn({ run_id, turn, error, at }: EndedTurn): Promise<SessionEvent | "skipped" | "unsaved"> {
    return this.serial(async () => {
      const { turns } = this;
      const run_generation = this.runGeneration(run_id);
      if (turns === null || run_generation === undefined || (error === null && !turns.failed)) return "skipped";
      const id = randomUUID();
      const event: SessionEvent = {
        id,
        seq: turns.reports.reduce((max, report) => Math.max(max, report.seq), 0) + 1,
        action: "report_hook_event",
        run_id,
        run_generation,
        body: { report_id: id, run_id, session_id: run_id, prompt_id: isUuid(turn) ? turn : id, event: error === null ? "Stop" : "StopFailure", error, observed_at: at },
        acked: false,
      };
      if (!checkTurnReport(event)) return "unsaved";
      return (await this.saveTurnReports({ failed: error !== null, reports: [...turns.reports, event] })) ? event : "unsaved";
    });
  }

  private dropTurnReports(ids: readonly string[]): Promise<boolean> {
    return this.serial(async () => {
      const { turns } = this;
      const reports = turns?.reports.filter((event) => !ids.includes(event.id));
      return turns === null || reports!.length === turns.reports.length || this.saveTurnReports({ ...turns, reports: reports! });
    });
  }

  // 적었을 때만 메모리를 바꾼다. serial 안에서만 부른다.
  private async saveTurnReports(next: TurnReportsDoc): Promise<boolean> {
    try {
      await this.write(this.turnsPath, JSON.stringify(next));
    } catch {
      return false;
    }
    this.turns = next;
    return true;
  }

  reopens(): Reopens {
    return this.reopened;
  }

  // 적었을 때만 메모리를 바꾼다. 적지 못하면 false다.
  saveReopens(next: Reopens): Promise<boolean> {
    return this.serial(async () => {
      try {
        await this.write(this.reopensPath, JSON.stringify(next));
      } catch {
        return false;
      }
      this.reopened = next;
      return true;
    });
  }

  private serial<T>(step: () => Promise<T>): Promise<T> {
    const run = this.queue.then(step, step);
    this.queue = run.catch(() => {});
    return run;
  }
}
