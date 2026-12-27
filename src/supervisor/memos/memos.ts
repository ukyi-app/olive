// 완료된 진단의 메모를 부탁받은 때부터 30일 남긴다: 담기, 읽기, 지우기. 글은 결과 폴더의 파일(files.ts)에, 실행 ID와 때와 지문은 장부의
// 색인(src/ledger/memos.ts)에 둔다. 색인에 열린 줄이 있는 파일만 읽힌다. 설명은 memos.md다.
//
// 담기는 곁다리다. 신호를 받는 함수는 메모리의 줄에 넣기만 하고, 장부와 파일은 tick만 만진다. tick은 한 번에 하나만 하고 던지지 않는다.
// 장부는 고장을 표시하지 않는 읽기와 쓰기로만 만진다.
import { createHash } from "node:crypto";
import type { Result } from "../../contract/v1/index.ts";
import type { Ledger, MemoEntry } from "../../ledger/index.ts";
import type { PeekableClock } from "../runtime/shared-clock.ts";
import { releaseResult } from "../scheduler/result-release.ts";
import { readBrief, readStored, type ReadGate, type ResultBackend, resultBody } from "../scheduler/result-store.ts";
import { memoOf } from "./content.ts";
import type { MemoFiles } from "./files.ts";

// 남기는 메모의 수. 파일 하나의 상한(MEMO_MAX_BYTES)과 곱한 것이 디스크의 상한이다. 넘으면 새것을 담지 않는다: 있던 것을 밀어내면 30일이라는 약속이
// 깨진다.
export const MEMO_MAX_COUNT = 1_000;
// 끝나지 않은 도구 호출 때문에 담기를 미루는 상한. 담기는 동기라 그동안 하면 호출의 시한이 지날 수 있고, 호출이 끝없이 이어져도 담기게 한다.
export const MEMO_HOLD_MAX_MS = 5 * 60_000;

export type MemoMode = "off" | "on" | "purge";

export type MemoNote = {
  readonly runId: string | null;
  // skipped: 담지 않을 진단이다. failed: 담으려 했으나 못 했다. 감독이 다시 뜨면 원래 결과를 읽을 수 있는 동안 한 번 더 해 본다.
  // purged: 지우기 모드에서 색인의 줄과 파일이 하나도 남지 않았음을 확인했다.
  readonly outcome: "kept" | "skipped" | "failed" | "purged";
  // 글은 싣지 않는다.
  readonly reason: string | null;
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
// 담아도 되는지는 장부의 색인이 정한다(peekMemoSource, recordMemo).
const ALWAYS_READABLE: ReadGate = { readable: () => ({ known: true, value: true }) };

// ---- 읽기 ----

export interface MemoHead {
  readonly runId: string;
  // 부탁을 받은 때와 담은 때.
  readonly askedAt: number;
  readonly keptAt: number;
  readonly expiresAt: number;
}
const headOf = ({ runId, askedAt, keptAt, expiresAt }: MemoEntry): MemoHead => ({ runId, askedAt, keptAt, expiresAt });

type Index = Pick<Ledger, "peekMemos">;
// 지금 읽을 수 있는 줄. 장부를 읽지 못했거나, 사본에서 뜬 장부라 그 뒤의 잊기를 모르면 null이다.
function openEntries(ledger: Index, now: number): MemoEntry[] | null {
  const read = ledger.peekMemos({ now });
  return read.known && !read.value.held ? read.value.entries.filter(({ open }) => open) : null;
}

// 지금 읽을 수 있는 메모의 목록. 늦게 부탁한 것부터다. unknown을 "없음"으로 바꾸지 않는다.
export function listMemos(ledger: Index, now: number): { readonly status: "ok"; readonly memos: readonly MemoHead[] } | { readonly status: "unknown" } {
  const entries = openEntries(ledger, now);
  return entries === null ? { status: "unknown" } : { status: "ok", memos: entries.map(headOf) };
}

export type MemoReadAnswer =
  | (MemoHead & { readonly status: "ok"; readonly summary: Result["summary"]; readonly items: Result["items"] })
  // 담은 적이 없거나, 30일이 지났거나, 취소했거나, 잊었다. 가르지 않는다.
  | { readonly status: "absent" }
  // 파일이 색인의 지문과 다르다.
  | { readonly status: "corrupt" }
  | { readonly status: "unknown" };

// 메모 하나. 비밀 검사를 다시 거친다: 담은 뒤에 규칙이 늘 수 있다. 검증하지 않은 글이므로 부르는 쪽이 그렇게 적어 준다.
export function readMemo({ ledger, files }: { readonly ledger: Index; readonly files: Pick<MemoFiles, "read"> }, { runId, now }: { readonly runId: string; readonly now: number }): MemoReadAnswer {
  const entries = openEntries(ledger, now);
  if (entries === null) return { status: "unknown" };
  const entry = entries.find((each) => each.runId === runId);
  if (entry === undefined) return { status: "absent" };
  const file = files.read(runId);
  if (file.status !== "ok") return { status: file.status };
  if (file.bytes.length !== entry.size || sha256(file.bytes) !== entry.digest) return { status: "corrupt" };
  const released = releaseResult(file.bytes);
  if (released.status !== "ok") return { status: released.status };
  return { status: "ok", ...headOf(entry), summary: released.result.summary, items: released.result.items };
}

// ---- 담기 ----

export interface MemoKeepPorts {
  readonly ledger: Pick<Ledger, "peekMemoSource" | "peekMissingMemos" | "recordMemo">;
  readonly backend: ResultBackend;
  readonly files: Pick<MemoFiles, "put">;
  // 하한을 올리지 않는 읽기만 쓴다. 올리면 다음 박자의 시계 판정이 바뀐다.
  readonly clock: Pick<PeekableClock, "peek">;
  // 지금 끝나지 않은 도구 호출이 있는가.
  readonly callsOpen: (now: number) => boolean;
  readonly log: (event: "memo_keep", fields: MemoNote) => void;
  readonly max?: number;
}

export interface MemoKeeper {
  // 결과가 확정된 실행. 역할은 가리지 않고 받는다.
  resultSettled(runId: string): void;
  // 기다리는 실행 하나를 담는다. 박자와 답 처리 뒤에만 부른다.
  tick(): void;
}

export function createMemoKeeper(ports: MemoKeepPorts): MemoKeeper {
  const { ledger, backend, files, max = MEMO_MAX_COUNT } = ports;
  const waiting = new Set<string>();
  // 앞 감독이 담기 전에 끝난 실행을 장부에서 이어받았는가.
  let resumed = false;
  let heldFrom: number | null = null;

  const note = (runId: string, outcome: MemoNote["outcome"], reason: string | null): void => {
    try {
      ports.log("memo_keep", { runId, outcome, reason });
    } catch {
      // 기록 실패는 담기를 바꾸지 않는다.
    }
  };

  function keep(runId: string, now: number): void {
    const source = ledger.peekMemoSource({ runId, now });
    if (!source.known) return note(runId, "failed", "ledger_unread");
    if (source.value === null || source.value.bar === "kept") return;
    const { owner, bar, brief, result } = source.value;
    if (bar !== null || result === null) return note(runId, "skipped", bar);
    if (brief === null) return note(runId, "skipped", "no_question");
    // 질문을 읽지 못하면 원문이 옮겨졌는지 견줄 수 없어 담지 않는다.
    const question = readBrief(backend, { ...brief, owner, now });
    if (question.status !== "ok") return note(runId, question.status === "unknown" ? "failed" : "skipped", `question_${question.status}`);
    const stored = readStored({ backend, gate: ALWAYS_READABLE }, { ref: result.storedRef, owner, digest: result.resultDigest });
    if (stored.status !== "ok") return note(runId, "failed", `result_${stored.status}`);
    const released = releaseResult(stored.bytes);
    if (released.status !== "ok") return note(runId, "failed", `result_${released.status}`);
    const made = memoOf(released.result, new TextDecoder().decode(question.bytes));
    if ("skip" in made) return note(runId, "skipped", made.skip);
    const bytes = resultBody(made.memo);
    // 파일이 먼저다. 색인에 적히지 못한 파일은 읽히지 않고 정리가 지운다. 여기서 지우지 않는다: 답을 잃은 쓰기가 실제로는 적혔을 수 있다.
    if (!files.put(runId, bytes)) return note(runId, "failed", "store");
    const answer = ledger.recordMemo({ runId, memoDigest: sha256(bytes), size: bytes.length, max, now });
    if (!answer.ok) return note(runId, "failed", answer.reason);
    note(runId, answer.outcome === "recorded" ? "kept" : "skipped", answer.outcome === "recorded" ? null : answer.outcome);
  }

  return {
    resultSettled(runId) {
      // 시계를 읽지 못하는 동안 줄이 자라지 않게 한다. 버린 것은 다음에 뜰 때 장부에서 이어받는다.
      if (waiting.size < max) waiting.add(runId);
      else note(runId, "failed", "too_many");
    },
    tick() {
      if (resumed && waiting.size === 0) return;
      const now = ports.clock.peek();
      if (now.state !== "ok") return;
      if (!ports.callsOpen(now.at)) heldFrom = null;
      else {
        heldFrom ??= now.at;
        if (now.at - heldFrom < MEMO_HOLD_MAX_MS) return;
      }
      if (!resumed) {
        const missing = ledger.peekMissingMemos({ now: now.at });
        if (missing.known) {
          resumed = true;
          for (const runId of missing.value) waiting.add(runId);
        }
        return;
      }
      const [runId] = waiting;
      waiting.delete(runId!);
      try {
        keep(runId!, now.at);
      } catch {
        note(runId!, "failed", "threw");
      }
    },
  };
}

// ---- 지우기 ----

export interface MemoSweepPorts {
  readonly ledger: Pick<Ledger, "peekMemos" | "closeMemos" | "eraseMemo">;
  readonly files: Pick<MemoFiles, "list" | "remove">;
  // 참이면 기한과 상관없이 모두 지운다.
  readonly purge: boolean;
  readonly log: (event: "memo_keep", fields: MemoNote) => void;
}

export type MemoSwept = { readonly deleted: readonly string[]; readonly failed: readonly string[]; readonly held: readonly string[] };

// 읽히지 않게 닫고, 파일을 지우고, 줄을 지운다. 어디서 끊겨도 닫힌 줄과 줄 없는 파일은 읽히지 않고, 다음 정리가 이어서 지운다.
// held는 줄은 열려 있는데 파일이 없는 메모다. 줄은 기한이 되면 지워진다.
export function createMemoSweep({ ledger, files, purge, log }: MemoSweepPorts): (now: number) => MemoSwept | "ledger" | "store" {
  let purged = false;
  return (now) => {
    const index = ledger.peekMemos({ now });
    if (!index.known) return "ledger";
    const { entries } = index.value;
    const due = entries.filter(({ open }) => purge || !open).map(({ runId }) => runId);
    if (due.length > 0 && !ledger.closeMemos({ runIds: due, now }).ok) return "ledger";
    const found = files.list();
    if (found === null) return "store";
    const deleted: string[] = [];
    const failed: string[] = [];
    for (const runId of due) (files.remove(runId) && ledger.eraseMemo({ runId }).ok ? deleted : failed).push(runId);
    const known = new Set(entries.map(({ runId }) => runId));
    for (const runId of found) if (!known.has(runId)) (files.remove(runId) ? deleted : failed).push(runId);
    if (purge && !purged && failed.length === 0) {
      purged = true;
      log("memo_keep", { runId: null, outcome: "purged", reason: null });
    }
    const present = new Set(found);
    return { deleted, failed, held: purge ? [] : entries.filter(({ runId, open }) => open && !present.has(runId)).map(({ runId }) => runId) };
  };
}

// ---- 조립 ----

export interface Memos {
  // 켰을 때만 있다.
  readonly keeper: MemoKeeper | null;
  // 켰거나, 지우기 모드거나, 끈 채로도 남은 메모가 있을 때 있다. 끈 감독은 새로 담지 않으므로 뜰 때 없던 것은 그 뒤에도 없다.
  readonly sweep: ReturnType<typeof createMemoSweep> | null;
}

export function createMemos(ports: Omit<MemoKeepPorts, "ledger" | "files"> & { readonly ledger: MemoKeepPorts["ledger"] & MemoSweepPorts["ledger"] & Pick<Ledger, "peekMemoCount">; readonly files: MemoFiles; readonly mode: MemoMode }): Memos {
  const { ledger, files, mode, log } = ports;
  const left = () => {
    const rows = ledger.peekMemoCount();
    // 모르면 있는 것으로 본다.
    return !rows.known || rows.value > 0 || files.list()?.length !== 0;
  };
  return {
    keeper: mode === "on" ? createMemoKeeper(ports) : null,
    sweep: mode !== "off" || left() ? createMemoSweep({ ledger, files, purge: mode === "purge", log }) : null,
  };
}
