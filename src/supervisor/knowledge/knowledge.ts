// 관리자가 병합한 지식 글을 현관에 물어 한 판(커밋 하나의 글 전부)으로 짓고, 세션이 고른 판을 메모리에만 쥔다. 설명은 knowledge.md다.
//
// - 글과 경로를 장부, 디스크, 기록, 예외에 두지 않는다. 기록에는 KnowledgeNote가 정한 결과 이름과 수치만 남긴다.
// - 전제: 감독이 다시 뜨면 본체의 세션도 새로 열리고(dispatch/session-loop.md), 부르는 쪽은 복원이 앞 세션을 끝내기 전에 link를 주지 않는다. 어느 하나라도
//   깨지면 고른 판을 메모리에만 두는 것으로는 한 세션이 두 판을 보게 된다.
// - 함정: 읽기를 다른 세션과 나누면 안 된다. 앞 세션의 읽기는 지우는 병합보다 먼저 시작했을 수 있어, 새 세션이 그것을 이어받으면 지운 글을 다시 고른다.
import { createHash } from "node:crypto";
import { type KnowledgeUnavailableReason, limits, type NoAnswerCause } from "../../contract/v2/index.ts";
import { scanText } from "../../secret-scan/scan.ts";
import type { KnowledgeLink } from "../frontdoor/link.ts";

// 판 하나를 읽는 예산(경과 시간)과, 같은 위치를 묻는 최대 횟수(첫 묻기 포함). 원문 조회(frontdoor/sources.ts)와 같은 식이다.
export const KNOWLEDGE_BUDGET_MS = 30_000;
export const KNOWLEDGE_ATTEMPTS_PER_POSITION = 3;
// 세션의 첫 물음과 규칙 글을 읽는 물음이 기다리는 상한. 본체는 첫 답을 쓰기 전에 규칙 글을 읽고, 읽지 못하면 다음 말에서 한 번 더 읽으므로(src/body/config.ts의
// KNOWLEDGE_FIRST) 그 답들이 이만큼 늦어질 수 있다. 5초 안에서 도구의 답이 오가는 몫을 뺀 값이다. 읽기는 이 시간이 지나도 이어지고, 같은 세션의 다음 물음이 그것을 받는다.
export const KNOWLEDGE_FIRST_WAIT_MS = 4_000;
// 묶음의 상한과 색인의 이름. 원천은 src/contract/v2.md "지식 글 조회"이고, 현관도 같은 값으로 만든다.
export const KNOWLEDGE_FILE_CHARS = 9_000;
export const KNOWLEDGE_FILES_MAX = 64;
export const KNOWLEDGE_INDEX = "INDEX.md";
// 이벤트 루프를 놓지 않고 글을 검사하는 시간.
const SLICE_MS = 20;

export interface KnowledgeFile {
  readonly path: string;
  readonly text: string;
}
// withheld는 감독이 비밀 검사에서 뺀 것이고 나머지는 현관이 적은 까닭이다. 경로에서 비밀을 보았으면 path가 null이다.
export interface LeftOut {
  readonly path: string | null;
  readonly reason: "too_large" | "not_utf8" | "withheld";
}
export interface Edition {
  readonly commit: string;
  readonly files: readonly KnowledgeFile[];
  readonly leftOut: readonly LeftOut[];
}

// 새로 읽지 못한 까닭. bundle_mismatch는 조각이 한 묶음으로 이어지지 않거나 digest가 다른 것, bundle_malformed는 묶음의 꼴이 어긋난 것이다.
export type KnowledgeFailure = KnowledgeUnavailableReason | NoAnswerCause | "budget" | "bundle_mismatch" | "bundle_malformed";
// stale이 null이 아니면 이 세션이 고를 때 새로 읽지 못해 앞 판을 쓴 것이다.
export interface Chosen {
  readonly edition: Edition;
  readonly stale: KnowledgeFailure | null;
}
export interface KnowledgeNote {
  readonly result: "ok" | "cancelled" | KnowledgeFailure;
  readonly files: number;
  readonly bytes: number;
  // 읽기를 시작해 끝날 때까지의 밀리초. 부르는 쪽이 기다린 시간이 아니다.
  readonly tookMs: number;
}

export interface KnowledgeDeps {
  // 지금 물어도 되는 현관 연결(붙지 않았거나 복원이 끝나지 않았으면 undefined). 연결마다 새 링크가 생기므로 부를 때마다 고른다.
  readonly link: () => KnowledgeLink | undefined;
  // 경과 시간 시계(밀리초, 뒤로 가지 않는다).
  readonly elapsed: () => number;
  readonly setTimer: (ms: number, fire: () => void) => () => void;
  readonly observe?: (note: KnowledgeNote) => void;
}
type SessionKey = { readonly id: string; readonly generation: number };
export interface Knowledge {
  // 이 세션의 판이 아직 없으면 읽기를 시작하고 바로 돌아온다. 본체가 부르기를 기다리면 첫 물음의 상한 안에 읽기가 끝나지 않는다. 뒤에 온 choose가 이 읽기에 얹힌다.
  // choose가 오기 전에 실패하면 판을 정하지 않고, 다른 세션의 읽기가 도는 중이면 그것을 끊기만 한다.
  // 함정: 이 세션에 말이 온 뒤에만 부른다. 처음 읽은 판이 그 세션의 판이라, 먼저 부르면 말이 오기 전에 병합한 글을 그 세션 내내 모른다.
  start(session: SessionKey): void;
  // 이 세션(ID와 세대)의 판. 처음 부를 때 새로 읽어 정하고 그 세션 동안 바꾸지 않는다. 읽지 못하면 앞 판이고, 앞 판도 없으면 null이다(정해지지 않아
  // 다음에 다시 읽는다). roomMs는 부르는 쪽이 기다릴 수 있는 시간이다. briefMs를 주면 그만큼만, 주지 않은 세션의 첫 물음은 KNOWLEDGE_FIRST_WAIT_MS까지만 기다리고,
  // 그때까지 읽지 못했으면 읽기를 둔 채 null이다. briefMs는 읽기 자체의 예산을 줄이지 않는다.
  choose(session: SessionKey, roomMs: number, briefMs?: number): Promise<Chosen | null>;
  // 이 세션이 이미 고른 판. 아직 고르지 않았으면 null이고, 읽기를 시작하거나 판을 정하지 않는다.
  chosen(session: SessionKey): Edition | null;
  // 지금의 main을 따로 읽는다. 어느 세션의 판도 아니라서 choose의 답과 앞 판을 바꾸지 않고, 세션의 읽기와 서로 이어받지 않는다. 읽지 못했으면 null이다.
  // 도는 읽기가 있으면 끝난 뒤에 묻고, 그 사이에 세션이 물으면 세션의 읽기가 이것이 끝나기를 기다린다. 기다려도 첫 물음의 상한은 그대로다.
  // 기록은 남기지 않는다: knowledge_read는 세션이 물은 결과다.
  latest(): Promise<Edition | null>;
  // 읽던 것을 버리고 더 읽지 않는다.
  stop(): void;
}

interface Bundle {
  readonly files: readonly KnowledgeFile[];
  readonly left_out: readonly { readonly path: string; readonly reason: "too_large" | "not_utf8" }[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.isWellFormed();
const isReason = (value: unknown): value is "too_large" | "not_utf8" => value === "too_large" || value === "not_utf8";

function isPath(value: unknown): value is string {
  if (value === KNOWLEDGE_INDEX) return true;
  if (!isText(value) || !value.endsWith(".md")) return false;
  const [top, ...rest] = value.split("/");
  return ["lessons", "runbooks", "skills"].includes(top!) && rest.length > 0 && rest.every((part) => part !== "" && part !== "." && part !== "..");
}

// 거듭된 경로도 여기서 걸린다.
const ascending = (rows: readonly { readonly path: string }[]): boolean => rows.every(({ path }, at) => at === 0 || rows[at - 1]!.path < path);

// 묶음의 바이트를 읽는다. 꼴이 하나라도 어긋나면 null이다: 일부만 받으면 빠진 글을 없는 글로 답한다.
export function readBundle(bytes: Uint8Array, commit: string): Bundle | null {
  let source: string;
  let value: unknown;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    value = JSON.parse(source);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.v !== 1 || value.commit !== commit || !Array.isArray(value.files) || !Array.isArray(value.left_out)) return null;
  const files: KnowledgeFile[] = [];
  for (const row of value.files as unknown[]) {
    if (!isRecord(row) || !isPath(row.path) || !isText(row.text) || [...row.text].length > KNOWLEDGE_FILE_CHARS) return null;
    files.push({ path: row.path, text: row.text });
  }
  const left_out: { path: string; reason: "too_large" | "not_utf8" }[] = [];
  for (const row of value.left_out as unknown[]) {
    if (!isRecord(row) || !isPath(row.path) || !isReason(row.reason)) return null;
    left_out.push({ path: row.path, reason: row.reason });
  }
  const paths = new Set(files.map(({ path }) => path));
  if (files.length + left_out.length > KNOWLEDGE_FILES_MAX || !ascending(files) || !ascending(left_out) || left_out.some(({ path }) => paths.has(path))) return null;
  // 다시 쓴 글이 같아야 한다: 모르는 칸, 거듭된 칸, 다른 차례와 표기를 JSON.parse만으로는 알 수 없다.
  return JSON.stringify({ v: 1, commit, files, left_out }) === source ? { files, left_out } : null;
}

export function createKnowledge(deps: KnowledgeDeps): Knowledge {
  // 쥐는 판은 여기의 하나와 읽는 중인 하나, 많아야 둘이다.
  let held: (Chosen & { readonly key: string }) | null = null;
  let reading: { readonly key: string; readonly work: Promise<Chosen | null>; readonly stop: AbortController } | null = null;
  // 마지막으로 물은 세션. 그 세션의 첫 물음인지 가른다.
  let asked: string | null = null;
  // 어느 세션의 것도 아닌 읽기. 현관은 지식 글 물음을 한 번에 하나만 처리하고 겹친 물음에는 답하지 않아, 세션의 읽기와 차례로 묻는다.
  let apart: Promise<unknown> | null = null;
  let ended = false;
  const ending = new AbortController();

  const note = (value: KnowledgeNote): void => {
    try {
      deps.observe?.(value);
    } catch {
      // 기록 실패는 판단을 바꾸지 않는다.
    }
  };

  // 묶음 하나의 바이트. 실패면 그 까닭이다.
  async function collect(end: number, signal: AbortSignal): Promise<{ readonly commit: string; readonly bytes: Uint8Array } | KnowledgeFailure> {
    const parts: Uint8Array[] = [];
    let first: { readonly commit: string; readonly digest: string; readonly total: number } | null = null;
    let offset = 0;
    let attempts = 0;
    for (;;) {
      const link = deps.link();
      if (link === undefined) return "disconnected";
      const waitMs = Math.floor(end - deps.elapsed());
      // 시계를 읽지 못해도(NaN) 묻지 않는 쪽이다.
      if (!(waitMs > 0)) return "budget";
      attempts += 1;
      let outcome: Awaited<ReturnType<KnowledgeLink["fetchKnowledgePiece"]>>;
      try {
        outcome = await link.fetchKnowledgePiece({ commit: first?.commit ?? null, offset }, { waitMs, signal });
      } catch {
        return "disconnected";
      }
      // 부르는 쪽이 취소를 따로 본다. 여기서는 더 묻지 않으면 된다.
      if (signal.aborted) return "timeout";
      if (!outcome.answered) {
        if (outcome.cause === "timeout" && attempts < KNOWLEDGE_ATTEMPTS_PER_POSITION) continue;
        return outcome.cause;
      }
      const { piece } = outcome;
      if (piece.state === "unavailable") return piece.reason;
      first ??= { commit: piece.commit, digest: piece.bundle_digest, total: piece.total };
      if (piece.commit !== first.commit || piece.bundle_digest !== first.digest || piece.total !== first.total) return "bundle_mismatch";
      const bytes = new Uint8Array(Buffer.from(piece.chunk_b64url, "base64url"));
      const next = offset + bytes.length;
      // 끝이 아닌 조각이 꽉 차므로 묻는 위치의 수도 여기서 막힌다.
      if (first.total > limits.KNOWLEDGE_MAX_BYTES || bytes.length === 0 || next > first.total || (next < first.total && bytes.length !== limits.KNOWLEDGE_CHUNK_MAX_BYTES)) return "bundle_mismatch";
      parts.push(bytes);
      offset = next;
      attempts = 0;
      if (offset < first.total) continue;
      const joined = new Uint8Array(Buffer.concat(parts));
      return createHash("sha256").update(joined).digest("hex") === first.digest ? { commit: first.commit, bytes: joined } : "bundle_mismatch";
    }
  }

  // 글마다 비밀 검사를 지난 판. 원문은 이 함수 밖으로 나가지 않는다. 검사는 동기라 글 사이에서 쉰다.
  async function screened(commit: string, bundle: Bundle, signal: AbortSignal): Promise<Edition> {
    const files: KnowledgeFile[] = [];
    const leftOut: LeftOut[] = bundle.left_out.map(({ path, reason }) => ({ path: scanText(path).verdict === "clean" ? path : null, reason }));
    let slice = deps.elapsed();
    for (const { path, text } of bundle.files) {
      if (!(deps.elapsed() - slice < SLICE_MS)) {
        await new Promise<void>((resolve) => void deps.setTimer(0, resolve));
        if (signal.aborted) break;
        slice = deps.elapsed();
      }
      const named = scanText(path).verdict === "clean";
      const scanned = scanText(text);
      if (!named || scanned.verdict === "blocked") leftOut.push({ path: named ? path : null, reason: "withheld" });
      else files.push({ path, text: scanned.text });
    }
    return { commit, files, leftOut };
  }

  // 판 하나를 현관에서 읽는다. 쥔 판을 건드리지 않는다.
  async function fetched(end: number, signal: AbortSignal): Promise<{ readonly edition: Edition; readonly bytes: number } | KnowledgeFailure | "cancelled"> {
    let got = await collect(end, signal);
    // 읽는 사이에 main이 움직였다. 처음부터 한 번만 다시 묻는다.
    if (got === "changed" && !signal.aborted) got = await collect(end, signal);
    if (signal.aborted) return "cancelled";
    if (typeof got === "string") return got;
    const bundle = readBundle(got.bytes, got.commit);
    if (bundle === null) return "bundle_malformed";
    const edition = await screened(got.commit, bundle, signal);
    return signal.aborted ? "cancelled" : { edition, bytes: got.bytes.length };
  }

  async function read(key: string, budgetMs: number, signal: AbortSignal): Promise<Chosen | null> {
    const from = deps.elapsed();
    if (apart !== null) await apart;
    const result = signal.aborted ? "cancelled" : await fetched(from + budgetMs, signal);
    // 읽기가 끝나고 여기서 이어지는 사이에도 새 세션이 이 읽기를 버릴 수 있다.
    const got = signal.aborted ? "cancelled" : result;
    const tookMs = Math.round(deps.elapsed() - from);
    note(typeof got === "string" ? { result: got, files: 0, bytes: 0, tookMs } : { result: "ok", files: got.edition.files.length, bytes: got.bytes, tookMs });
    // 아직 묻지 않은 세션의 실패로 앞 판을 정하면, 첫 물음 전에 현관이 나아져도 지운 글이 그 세션 내내 나온다.
    if (got === "cancelled" || (typeof got === "string" && asked !== key)) return null;
    if (typeof got !== "string") held = { key, edition: got.edition, stale: null };
    else if (held !== null) held = { key, edition: held.edition, stale: got };
    return held;
  }

  // 이 세션의 읽기. 도는 것이 있으면 그것이고, 다른 세션의 것은 버린다. 거절되지 않는다.
  const readingFor = (key: string, budgetMs: number): Promise<Chosen | null> => {
    if (reading?.key === key) return reading.work;
    reading?.stop.abort();
    const stop = new AbortController();
    const work = read(key, budgetMs, stop.signal)
      .catch(() => null)
      .finally(() => {
        if (reading?.stop === stop) reading = null;
      });
    reading = { key, work, stop };
    return work;
  };
  const keyOf = ({ id, generation }: SessionKey): string => `${id}/${generation}`;

  // 읽기를 waitMs까지만 기다린다. 시간이 다하면 모름(null)이고 읽기는 그대로 둔다.
  const within = (work: Promise<Chosen | null>, waitMs: number): Promise<Chosen | null> =>
    new Promise((resolve) => {
      const cancel = deps.setTimer(Math.max(0, waitMs), () => resolve(null));
      void work.then((chosen) => (cancel(), resolve(chosen)));
    });

  return {
    start(session) {
      const key = keyOf(session);
      if (ended || held?.key === key) return;
      // 현관은 지식 글 물음을 한 번에 하나만 처리하고 겹친 물음에는 답하지 않는다. 끊어도 현관의 일은 이어지므로, 바로 물으면 그 물음이 버려진다.
      if (reading !== null && reading.key !== key) return reading.stop.abort();
      void readingFor(key, KNOWLEDGE_BUDGET_MS);
    },
    choose(session, roomMs, briefMs) {
      const key = keyOf(session);
      if (ended) return Promise.resolve(null);
      if (held?.key === key) return Promise.resolve(held);
      const waitMs = Math.min(roomMs, briefMs ?? (asked === key ? roomMs : KNOWLEDGE_FIRST_WAIT_MS));
      asked = key;
      return within(readingFor(key, Math.min(KNOWLEDGE_BUDGET_MS, roomMs)), waitMs);
    },
    chosen: (session) => (held?.key === keyOf(session) ? held.edition : null),
    async latest() {
      while (reading !== null || apart !== null) await (reading?.work ?? apart);
      if (ended) return null;
      const work = fetched(deps.elapsed() + KNOWLEDGE_BUDGET_MS, ending.signal).catch(() => null);
      apart = work;
      const got = await work;
      apart = null;
      return ending.signal.aborted || got === null || typeof got === "string" ? null : got.edition;
    },
    stop() {
      ended = true;
      ending.abort();
      reading?.stop.abort();
    },
  };
}
