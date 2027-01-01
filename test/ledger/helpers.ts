// 장부 시험의 공용 도구. 장부 파일은 시험마다 임시 폴더에 만들고 지운다(저장소에 남기지 않는다).
import { afterEach } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AdmitRunInput, type EnvelopeFrom, type FrontDoorSentAction, type Ledger, openLedger, type OpenOptions } from "../../src/ledger/index.ts";
import { RESTORE_KEY } from "../../src/ledger/ledger.ts";
import { createToolPorts, type ToolAdapterDeps } from "../../src/supervisor/runtime/tools-adapter.ts";
import type { ToolBriefPort, ToolLedgerPort } from "../../src/supervisor/scheduler/tools.ts";

const dirs: string[] = [];
const ledgers: Ledger[] = [];
afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export function tempDir(): string {
  // 장부는 폴더 경로에 링크가 있으면 열지 않는다. 임시 폴더가 링크인 환경에서도 실제 경로를 쓴다.
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "olive-ledger-"));
  dirs.push(dir);
  return dir;
}

export function tempPath(): string {
  return join(tempDir(), "ledger.db");
}

export const NOW = 1_800_000_000_000;
export const clock = () => NOW;

// 파일이 없으면 첫 설치(create), 있으면 재개방(reopen)으로 연다. 열기의 구분 자체를 보는 시험은 openLedger를 직접 부른다.
export function open(path: string, options: Partial<OpenOptions> = {}): Ledger {
  const result = openLedger(path, { clock, mode: existsSync(path) ? "reopen" : "create", ...options });
  if (!result.ok) throw new Error(`열지 못함: ${result.reason} ${result.detail}`);
  ledgers.push(result.ledger);
  return result.ledger;
}

export const id = () => randomUUID();
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function worker(overrides: Partial<AdmitRunInput> = {}): AdmitRunInput {
  return {
    kind: "worker",
    runId: id(),
    dedupeKey: null,
    inputRequestId: null,
    role: "diagnosis",
    snapshotDigest: digest("snapshot"),
    inputDigest: digest("input"),
    profileRevision: "profile-1",
    policyRevision: "policy-1",
    executorId: "executor/diagnosis/0/store-a",
    credential: { account: "acct-a", method: "subscription", revision: "cred-3", digest: digest("credential bytes") },
    deadlineAt: NOW + 600_000,
    budgetLeft: 50_000,
    now: NOW,
    ...overrides,
  };
}

export function session(overrides: Partial<AdmitRunInput> = {}): AdmitRunInput {
  return { ...worker(), kind: "session", role: null, snapshotDigest: null, executorId: "executor/session/0/store-s", ...overrides };
}

// 재시작 복원을 다 거친 장부처럼 만든다: 정지 기록이 없으면 0(정지 아님)을 적고 접수를 연다.
// 복원의 단계 자체를 보는 시험은 Restorer를 쓴다. 이 도우미는 쓰기 규칙만 보는 시험이 복원을 매번 돌리지 않게 한다.
export function ready(ledger: Ledger): Ledger {
  if (ledger.readStop().known && (ledger.readStop() as { value: unknown }).value === null) must(ledger.applyStop({ generation: 0, stopped: false, now: NOW }));
  grant(ledger);
  return ledger;
}

// 복원 시도 하나를 건너뛰어 접수 허가만 낸다(정지 중이면 허가가 나지 않는다).
export function grant(ledger: Ledger): boolean {
  const attempt = ledger.beginRestore(RESTORE_KEY);
  ledger.pinRestore(RESTORE_KEY, attempt);
  return ledger.grantIntake(RESTORE_KEY, attempt);
}

export function from(run: { executorId: string; runGeneration: number }): EnvelopeFrom {
  return { sender: run.executorId, runGeneration: run.runGeneration };
}

export const WORKER_EXECUTOR = "executor/diagnosis/0/store-a";
export const SESSION_EXECUTOR = "executor/session/0/store-s";

// nonce 하나를 써서 nonces 표에 줄을 남긴다. 이관 시험의 보존 비교가 이 표를 빈 것끼리 비교하지 않게 한다. 돌려준 함수는 같은
// (낸 쪽, nonce)를 다른 장부 핸들로 다시 써 보고, 기록이 남아 있으면 재사용으로 거절돼 false다.
// NonceStore.consume은 Promise로 답해도 되므로 두 번 다 기다린 값을 본다.
export async function consumedNonce(ledger: Ledger): Promise<(later: Ledger) => Promise<boolean>> {
  const nonce = randomBytes(16).toString("hex");
  const expiresAt = NOW + 60_000;
  if ((await ledger.nonceStore().consume(WORKER_EXECUTOR, nonce, expiresAt)) !== true) throw new Error("새 nonce를 쓰지 못함");
  return async (later) => await later.nonceStore().consume(WORKER_EXECUTOR, nonce, expiresAt);
}

// 정지 세대 0(정지 아님)을 적고 작업자 실행을 preparing까지 올린다.
export function startedWorker(ledger: Ledger, overrides: Partial<AdmitRunInput> = {}) {
  ready(ledger);
  const admitted = ledger.admitRun(worker(overrides));
  if (!admitted.ok) throw new Error(`admit: ${admitted.reason}`);
  const requestId = id();
  const started = ledger.startRun({ runId: admitted.run.runId, requestId, stopGeneration: 0, now: NOW });
  if (!started.ok) throw new Error(`start: ${started.reason}`);
  return { runId: admitted.run.runId, requestId, from: from(admitted.run) };
}

// 감독이 현관에 낸 출력 하나를 판 15의 묶음 쓰기(recordFrontDoorOutput)로 적는다. 두 세대는 장부의 지금 값이고, 게시는 게시 연결도
// 같은 트랜잭션에 적는다. 접수가 열려 있어야 한다(start). 후보 digest의 기본값은 digest("candidate")다(진행 표시는 null).
export function sendOutput(
  ledger: Ledger,
  action: FrontDoorSentAction,
  options: { jobId?: string; candidateDigest?: string | null; runId?: string | null; requestDigest?: string; now?: number } = {},
) {
  const jobId = options.jobId ?? id();
  const stop = ledger.readStop();
  const epoch = ledger.runEpoch();
  if (!stop.known || stop.value === null || !epoch.known) throw new Error("정지 기록이나 실행 세대를 모른다");
  return must(
    ledger.recordFrontDoorOutput({
      recipient: "front-door",
      jobId,
      action,
      requestDigest: options.requestDigest ?? digest(`${action} ${jobId}`),
      candidateDigest: options.candidateDigest !== undefined ? options.candidateDigest : action === "progress_update" ? null : digest("candidate"),
      stopGeneration: stop.value.generation,
      executionGeneration: epoch.value,
      publication: action === "publication_candidate" ? { runId: options.runId ?? null } : null,
      now: options.now ?? NOW,
    }),
  );
}

// 세션 실행기의 규칙 확인 보고(D-51). marker는 재시작 뒤 표식, permit은 그 세대의 시작 허가다.
export function ruleCheckInput(marker: string | null, permit: string | null, outcome: "rule_present" | "rule_missing" = "rule_present") {
  const reportId = id();
  return { reportId, outcome, firstMarkerDigest: digest(`first:${reportId}`), restartedMarkerDigest: marker, startPermitId: permit, checkedAt: NOW, bodyDigest: digest(`rc:${reportId}`), now: NOW };
}

// 다음 세대 세션 실행기의 인수 영수증(D-50). 낸 쪽은 applyReceipt의 from으로 따로 넘긴다.
export function takeoverInput(previousRunId: string, marker: string, permit: string) {
  const receiptId = id();
  return { action: "receipt_session_takeover" as const, receiptId, previousRunId, newGenerationMarkerDigest: marker, startPermitId: permit, takenOverAt: NOW, bodyDigest: digest(`tk:${receiptId}`), now: NOW };
}

// 세션 하나를 연다. previous를 주면 그 세션에 정지를 적고 같은 실행기의 인수로 이어 연다(교체).
export function beginSession(ledger: Ledger, options: { now?: number; previous?: { runId: string; runGeneration: number } } = {}) {
  const { now = NOW, previous } = options;
  if (previous !== undefined) must(ledger.recordStopInstruction({ runId: previous.runId, requestId: id(), action: "session_stop", stopGeneration: 0, now, reason: "daily_rotation" }));
  const { runId, runGeneration } = must(ledger.admitRun(session({ now, deadlineAt: now + 600_000 }))).run;
  const marker = digest(`marker:${runId}`);
  const permit = id();
  let takeoverReceiptId: string | null = null;
  if (previous !== undefined) {
    const takeover = { ...takeoverInput(previous.runId, marker, permit), takenOverAt: now, now };
    must(ledger.applyReceipt(takeover, { sender: SESSION_EXECUTOR, runGeneration: previous.runGeneration }));
    takeoverReceiptId = takeover.receiptId;
  }
  const check = { ...ruleCheckInput(marker, permit), checkedAt: now, now };
  must(ledger.applyRuleCheck(check, { sender: SESSION_EXECUTOR }));
  const [sessionId, requestId] = [id(), id()];
  must(ledger.startSession({ runId, requestId, stopGeneration: 0, now, sessionId, generationMarkerDigest: marker, takeoverReceiptId, ruleCheckId: check.reportId, handoffRef: null, handoffDigest: null }));
  return { sessionId, runId, runGeneration, requestId };
}

export function must<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) throw new Error(`실패: ${JSON.stringify(result)}`);
  return result as Extract<T, { ok: true }>;
}

// 처리기의 장부 포트 셋(조회 둘과 기록)은 감독 조립의 도구 어댑터(src/supervisor/runtime/tools-adapter.ts의 createToolPorts)가 만든
// 것을 그대로 쓴다. 어댑터는 새 줄의 참조 후보를 난수 16바이트로 만들므로, 그 바이트를 nextRef가 낸 UUID에서 꺼내 준다(v4 꼴의 값만
// 같은 글로 돌아온다). 취소(requestCancel)는 어댑터 안에서 지시 송신까지 묶여 있어 여기서 내지 않는다.
export function adapterToolPorts(ledger: Ledger, nextRef: () => string = randomUUID): Pick<ToolLedgerPort, "findByRetryKey" | "readOwnedWork" | "recordStart"> {
  const random = {
    bytes(length: number): Uint8Array {
      const hex = nextRef().replaceAll("-", "");
      if (length !== 16 || !/^[0-9a-f]{32}$/.test(hex)) throw new Error(`참조 후보로 쓸 수 없는 값: ${length}`);
      return Uint8Array.from(Buffer.from(hex, "hex"));
    },
  };
  const port = createToolPorts({
    ledger,
    policy: { judge: () => "allowed" },
    config: { purposeBriefMaxChars: 200 },
    random,
    // 질문 보관소는 이 묶음이 내는 셋에 쓰이지 않는다.
    results: {} as ToolAdapterDeps["results"],
    // 취소 어댑터는 만들 때 관측 포트만 본다. 나머지는 취소를 부를 때만 쓰이고 이 묶음은 취소를 내지 않는다.
    cancel: { observe: () => {} } as unknown as ToolAdapterDeps["cancel"],
  }).ledger;
  return { findByRetryKey: port.findByRetryKey, readOwnedWork: port.readOwnedWork, recordStart: port.recordStart };
}

// 처리기의 질문 포트의 대역. 참조는 소유자마다 정해 둔 값이고 digest는 질문 글의 것이다. 실제 보관소로 도는 길은
// test/supervisor/runtime/tools-adapter.test.ts가 본다.
export function briefPort(sourceOf: (owner: string) => string): ToolBriefPort {
  const place = (q: { owner: string; brief: string }) => ({ sourceRef: sourceOf(q.owner), inputDigest: digest(q.brief) });
  return { place: (q) => ({ known: true, value: place(q) }), store: (q) => ({ known: true, value: { ok: true, ...place(q) } }) };
}
