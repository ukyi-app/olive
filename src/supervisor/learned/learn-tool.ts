// 본체의 도구 learn: 관리자가 대화에서 알려 준 문장을 저장하고, 빼고, 바로잡는 표시를 거두고, 지금 있는 것을 보인다. 설명은 learned.md다.
//
// - 근거는 관리자가 직접 친 글(입력 자료의 request 칸)뿐이다. quoted와 record에는 남의 글과 올리브의 답이 있어 출처 검사(origin.ts)에 넘기지 않는다.
// - 저장의 마지막 걸음(다시 보기, 바로잡을 것 찾기, 파일, 장부)에서는 쉬지 않는다. 쉬면 그사이의 정리가 줄 없는 새 파일을 지우고, 거둔 말의 문장이 남는다.
// - 장부, 원문, 세션의 판을 읽지 못한 것은 unknown이고 아무것도 바꾸지 않는다. "없다"로 바꾸지 않는다.
// - 기록에는 한 일과 거절의 이름만 남긴다. 문장, 조각, 번호, 경로는 싣지 않는다.
import { LEARN_RETENTION_MS, type LearnedRecordInput } from "../../ledger/index.ts";
import { SPOKEN_KEY, SPOKEN_PIN, SPOKEN_SECRET } from "../../secret-scan/names.ts";
import { scanText } from "../../secret-scan/scan.ts";
import { newUuid } from "../dispatch/envelopes.ts";
import type { ToolCallFacts, ToolHandler } from "../dispatch/tool-calls.ts";
import { admit, type AdmitRefusal, isPlainObject } from "../frontdoor/reply-tool.ts";
import type { Edition } from "../knowledge/knowledge.ts";
import { SEARCH_ANSWER_BY_MS } from "../memory/search-memory.ts";
import { sentencesIn } from "./file-lines.ts";
import { CALLED, isBare, judgeOrigin, type OriginVerdict, type OriginWord, plain } from "./origin.ts";
import { createServed } from "./served.ts";
import { koreanDay, LEARN_SENTENCE_CHARS, LEARNED_PAGE, type LearnedPorts, type LearnGrade, type LearnKind, pageDigest, type ServeLearned, stateOf } from "./types.ts";

export const LEARN = "learn";
// 보기가 한 번에 주는 문장의 수.
export const LEARN_LIST_MAX = 10;
export const LEARN_REFUSALS = [
  "unknown_field",
  "malformed_argument",
  "input_closed",
  "origin_not_allowed",
  "sentence_not_allowed",
  "secret",
  "basis_not_found",
  "not_own_words",
  "unknown_target",
  "unknown_note",
  "already_gone",
  "too_many",
  "full",
] as const;
export type LearnRefusal = AdmitRefusal | (typeof LEARN_REFUSALS)[number];

// 날짜는 모두 한국 날짜다.
export interface ListedNote {
  readonly note_id: string;
  readonly said_on: string;
  readonly kind: LearnKind;
  readonly grade: LearnGrade;
  readonly state: "waiting" | "merged";
  readonly replaces: string | null;
  readonly sentence: string;
}
export type LearnAnswer =
  // replaces: 부탁받은 바로잡을 것. 정리한 말(arranged)은 다른 글을 바로잡지 못해 늘 null이다.
  | { readonly outcome: "ok"; readonly tool: typeof LEARN; readonly did: "saved"; readonly note_id: string; readonly grade: LearnGrade; readonly used_before_merge: boolean; readonly expires_on: string; readonly replaces: string | null }
  // merged: 병합된 글에도 있어, 지우는 변경까지 병합해야 사라진다. unmarked: 함께 사라진 표시의 대상이다.
  | { readonly outcome: "ok"; readonly tool: typeof LEARN; readonly did: "dropped"; readonly note_id: string; readonly merged: boolean; readonly unmarked: string | null }
  | { readonly outcome: "ok"; readonly tool: typeof LEARN; readonly did: "unmarked"; readonly note_id: string; readonly target: string }
  // not_shown: 있지만 싣지 않은 수. 자리가 없거나 글을 읽지 못한 것이다.
  | { readonly outcome: "ok"; readonly tool: typeof LEARN; readonly did: "listed"; readonly notes: readonly ListedNote[]; readonly not_shown: number }
  | { readonly outcome: "refused"; readonly tool: typeof LEARN; readonly reason: LearnRefusal; readonly field: string | null }
  | { readonly outcome: "unknown"; readonly tool: typeof LEARN };
type NoAnswer = Exclude<LearnAnswer, { outcome: "ok" }>;

export interface LearnTool {
  readonly handlers: Readonly<Record<string, ToolHandler>>;
  readonly serve: ServeLearned;
  // 그 세션에 내준 문장 가운데 잊은 말에서 온 것이 있는가.
  readonly served: (runId: string) => boolean;
}

const FRONT_DOOR = "front-door";
const UNKNOWN: NoAnswer = Object.freeze({ outcome: "unknown", tool: LEARN });
const refuse = (reason: LearnRefusal, field: string | null = null): NoAnswer => ({ outcome: "refused", tool: LEARN, reason, field });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KINDS: readonly LearnKind[] = ["fact", "rule", "preference", "cause"];
const BASIS_MAX = 3;
const BASIS_CHARS = 300;
// 장부의 CHECK와 같다(ledger/learned.ts의 TARGET_CHARS).
const TARGET_CHARS = 120;
// 줄을 가르거나 보이지 않게 글의 차례를 바꾸는 글자. 병합된 글의 한 줄에 그대로 실린다.
const UNPRINTABLE = /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u;
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

// 공통 검사는 "이름=값"이나 아는 꼴만 잡아 "현관 핀 번호는 0000이야"를 지나친다. 저장은 되돌리기 어려우므로 이름이 비밀을 뜻하면 값의 꼴을 짐작하지 않고 막는다.
// 공통 검사가 가려서 통과시킨 것도 비밀로 본다: 저장할 글이 검사한 글과 달라진다.
// 기호를 둔 꼴과 뗀 꼴을 모두 본다: 떼면 "door_pin"의 이름이 앞말에 붙고, 두면 "번ㅎ**ㅗ**"가 한 글자로 합쳐지지 않는다.
function holdsSecret(typed: string): boolean {
  if (scanText(typed).verdict !== "clean") return true;
  // 부른 표기의 번호는 핀의 숫자가 아니다.
  const said = typed.replace(CALLED, "@");
  return [said, said.replace(/[^\p{L}\p{N}\s]/gu, "")].map(plain).some(
    (text) =>
      SPOKEN_SECRET.test(text) ||
      (SPOKEN_PIN.test(text) && (text.match(/\p{Nd}/gu) ?? []).length >= 3) ||
      (SPOKEN_KEY.test(text) && text.split(/\s+/).some((word) => [...word].length >= 8 && /[a-z]/.test(word) && /\p{Nd}/u.test(word))),
  );
}

interface Save {
  readonly op: "save";
  readonly sentence: string;
  readonly kind: LearnKind;
  readonly basis: readonly string[];
  readonly replaces: string | null;
}
type Command = Save | { readonly op: "drop" | "unmark"; readonly noteId: string } | { readonly op: "list" };

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value !== "" && value.isWellFormed() && [...value].length <= max;

function commandOf(args: unknown): Command | NoAnswer {
  if (!isPlainObject(args)) return refuse("malformed_argument");
  const { sentence, kind, basis, replaces, drop, unmark, list, ...others } = args;
  const [unknownField] = Object.keys(others);
  if (unknownField !== undefined) return refuse("unknown_field", unknownField);
  const named = (names: readonly string[]): string[] => names.filter((name) => args[name] !== undefined);
  const [op, second] = named(["sentence", "drop", "unmark", "list"]);
  const [ofSave] = named(["kind", "basis", "replaces"]);
  if (second !== undefined) return refuse("malformed_argument", second);
  if (op === undefined) return refuse("malformed_argument", ofSave === undefined ? null : "sentence");
  if (op !== "sentence" && ofSave !== undefined) return refuse("malformed_argument", ofSave);
  if (op === "list") return list === true ? { op } : refuse("malformed_argument", op);
  if (op === "drop" || op === "unmark") {
    const noteId = op === "drop" ? drop : unmark;
    return typeof noteId === "string" && UUID.test(noteId) ? { op, noteId } : refuse("malformed_argument", op);
  }
  if (typeof sentence !== "string") return refuse("malformed_argument", "sentence");
  const known = KINDS.find((name) => name === kind);
  if (known === undefined) return refuse("malformed_argument", "kind");
  if (!Array.isArray(basis) || basis.length < 1 || basis.length > BASIS_MAX || !basis.every((piece) => isText(piece, BASIS_CHARS))) return refuse("malformed_argument", "basis");
  if (replaces !== undefined && !isText(replaces, TARGET_CHARS)) return refuse("malformed_argument", "replaces");
  if (!isText(sentence, LEARN_SENTENCE_CHARS)) return refuse("sentence_not_allowed", "sentence");
  if (holdsSecret(sentence)) return refuse("secret", "sentence");
  if (!isBare(sentence) || !VISIBLE.test(sentence)) return refuse("sentence_not_allowed", "sentence");
  return { op: "save", sentence, kind: known, basis: basis as string[], replaces: replaces ?? null };
}

export function createLearnTool(ports: LearnedPorts): LearnTool {
  const { ledger, files } = ports;
  const served = createServed(ledger);

  // 호출 하나의 시계. 앞에서 본 것보다 이른 시각을 내지 않는다(memory/search-memory.ts의 searchClock과 같은 까닭). 읽지 못하면 null이다.
  const callClock = (): (() => number | null) => {
    let latest = 0;
    return () => {
      const read = ports.clock.peek();
      if (read.state !== "ok") return null;
      latest = Math.max(latest, read.at);
      return latest;
    };
  };

  // 이 호출을 지금 받아도 되는가. 되면 그때의 시각이다. 판정은 지난 일 찾기와 같다(learn-tool.test.ts가 둘을 견준다).
  function allowed(facts: ToolCallFacts, owner: string, nowAt: () => number | null): number | NoAnswer {
    const now = nowAt();
    if (now === null) return UNKNOWN;
    const turn = ledger.peekTurn({ sender: FRONT_DOOR, inputJobId: owner, now });
    if (!turn.known) return UNKNOWN;
    const { stop, session, processing, input } = turn.value;
    const admitted = admit(
      {
        session: {
          context: () => ({ known: true, value: { session: facts.session, inputJobId: owner, callId: facts.callId } }),
          liveSession: () => ({ known: true, value: session === null ? null : { id: session.sessionId, generation: session.generation } }),
          processingInput: () => ({ known: true, value: processing }),
        },
        stop: () => (stop === null ? { known: false } : { known: true, stopped: stop.stopped }),
      },
      facts,
    );
    if ("refused" in admitted) return admitted.refused.outcome === "unknown" ? UNKNOWN : refuse(admitted.refused.reason);
    const after = nowAt();
    if (after === null) return UNKNOWN;
    if (input === null || input.expiresAt <= after) return refuse("input_closed");
    const origin = ports.originOf(input.source);
    if (origin === undefined) return UNKNOWN;
    // 경보의 글은 사람이 쓰지 않았다. 배운 문장의 근거가 되지 못하고, 그 글이 배운 문장을 빼거나 꺼내게 두지도 않는다.
    return origin === "admin" ? after : refuse("origin_not_allowed");
  }

  const editionOf = (facts: ToolCallFacts): Edition | null => ports.knowledge()?.chosen(facts.session) ?? null;
  // 이 세션의 판에 있는 배운 문장. 판을 모르거나 그 글을 읽지 못하면 null이다.
  function sentencesOf(edition: Edition | null): ReadonlyMap<string, string> | null {
    if (edition === null) return null;
    const page = edition.files.find(({ path }) => path === LEARNED_PAGE);
    if (page !== undefined) return sentencesIn(page.text);
    return edition.leftOut.some(({ path }) => path === LEARNED_PAGE) ? null : new Map();
  }

  // 원문의 request 칸과 인용이 함께 있었는지. 읽지 못하면 null이다. 요청기는 입력 자료의 꼴까지 본 바이트만 complete로 준다.
  async function typedOf(requestId: string, deadlineMs: number): Promise<Pick<OriginWord, "request" | "quoted"> | null> {
    const source = ports.source();
    if (source === null || !(deadlineMs > 0)) return null;
    const read = await source.read(requestId, { deadlineMs });
    if (read.kind !== "complete") return null;
    try {
      const { request, quoted } = JSON.parse(new TextDecoder().decode(read.bytes)) as { readonly request: string; readonly quoted: readonly string[] };
      return { request, quoted: quoted.length > 0 };
    } finally {
      read.bytes.fill(0);
    }
  }

  // 새것부터 읽고, 받는 판정이 나오면 앞의 말은 읽지 않는다: 출처 검사는 조각을 섞이지 않은 가장 새 말에서 찾으므로 더 읽어도 판정이 같다. 거절은 앞의 말이
  // 바꿀 수 있어 끝까지 읽는다: 지금 말에 인용으로 든 조각이 앞의 말에는 직접 한 말로 있을 수 있다. 원문을 읽지 못하면 null이다.
  async function verdictOf({ sentence, basis }: Save, words: readonly { readonly requestId: string; readonly receivedAt: number }[], end: number): Promise<OriginVerdict | { readonly refused: "secret" } | null> {
    const read: OriginWord[] = [];
    let verdict: OriginVerdict | null = null;
    for (const word of words) {
      const typed = await typedOf(word.requestId, Math.floor(end - ports.monoNow()));
      if (typed === null) return null;
      read.push({ ...word, ...typed });
      verdict = judgeOrigin({ sentence, basis, words: read });
      if ("grade" in verdict) break;
    }
    // 근거가 된 말에 비밀의 이름이 있으면 문장에 없어도 비밀이다. 이름만 빼거나("현관은 0000이다"), 꾸밈을 떼어 다른 낱말이 됐을 수 있다("암호**화분0000**").
    if (verdict === null || "refused" in verdict) return verdict;
    const { sources } = verdict;
    return read.some(({ requestId, request }) => sources.includes(requestId) && holdsSecret(request)) ? { refused: "secret" } : verdict;
  }

  // 바로잡을 것. 병합을 기다리는 문장은 이번에 닫고(replacing), 병합된 문장과 지식 글에는 표시를 단다(replaces).
  function targetOf(asked: string | null, facts: ToolCallFacts, now: number): Pick<LearnedRecordInput, "replaces" | "replacesDigest" | "replacing"> | NoAnswer {
    const mark = { replaces: asked, replacesDigest: null, replacing: null };
    if (asked === null) return mark;
    const edition = editionOf(facts);
    if (UUID.test(asked)) {
      const index = ledger.peekLearned({ now });
      if (!index.known) return UNKNOWN;
      const entry = index.value.entries.find(({ noteId }) => noteId === asked);
      const state = entry === undefined ? null : stateOf(entry, now);
      if (state === "waiting") return { ...mark, replaces: null, replacing: asked };
      if (state === "merged") return mark;
      const sentences = sentencesOf(edition);
      if (sentences === null) return UNKNOWN;
      return sentences.has(asked) ? mark : refuse("unknown_target", "replaces");
    }
    // 배운 글은 문장의 번호로만 바로잡는다: 경로로 받으면 배운 문장 전부를 틀린 글로 표시한다. 괄호는 병합된 글의 줄에서 경로의 끝과 섞인다.
    if (asked === LEARNED_PAGE || /[()]/.test(asked) || UNPRINTABLE.test(asked)) return refuse("unknown_target", "replaces");
    if (edition === null) return UNKNOWN;
    const file = edition.files.find(({ path }) => path === asked);
    if (file === undefined) return refuse("unknown_target", "replaces");
    return { ...mark, replacesDigest: pageDigest(file.text) };
  }

  // 파일, 장부의 차례로 담는다. null이면 담지 못했다. 함정: 기다리는 함수로 바꾸지 않는다(files.ts).
  function put(note: LearnedRecordInput, sentence: string): "recorded" | "full" | "too_many" | "withdrawn" | null {
    let outcome: ReturnType<typeof put> = null;
    try {
      if (files.put(note.noteId, new TextEncoder().encode(sentence))) {
        const done = ledger.recordLearned(note);
        if (done.ok) outcome = done.outcome;
      }
    } catch {
      // 적혔는지 모른다. 파일을 지우면 남은 줄은 정리가 닫는다.
    }
    // 지우지 못했으면 거절이라고 답하지 않는다: 문장이 파일로 남아 있고 정리가 다시 지운다.
    if (outcome !== "recorded" && !files.remove(note.noteId)) return null;
    return outcome;
  }

  async function save(command: Save, facts: ToolCallFacts, owner: string, nowAt: () => number | null, now: number, waitedMs: number, connected: () => boolean): Promise<LearnAnswer> {
    const end = ports.monoNow() + SEARCH_ANSWER_BY_MS - waitedMs;
    const words = ledger.peekLearnWords({ sessionId: facts.session.id, requestId: owner, now });
    if (!words.known) return UNKNOWN;
    if (words.value === null) return refuse("input_closed");
    const verdict = await verdictOf(command, words.value, end);
    if (verdict === null) return UNKNOWN;
    // 읽는 사이에 정지했거나, 말을 거뒀거나, 세션이나 연결이 바뀌었을 수 있다. 여기부터 답까지는 쉬지 않는다.
    if (!connected()) return UNKNOWN;
    const at = allowed(facts, owner, nowAt);
    if (typeof at !== "number") return at;
    if ("refused" in verdict) return refuse(verdict.refused, "basis");
    const { grade, sources, saidAt } = verdict;
    // 정리한 말이 관리자가 병합한 글을 가리지 못한다.
    const replaces = grade === "said" ? command.replaces : null;
    const target = targetOf(replaces, facts, at);
    if ("outcome" in target) return target;
    const noteId = newUuid(ports.random);
    if (noteId === null) return UNKNOWN;
    const outcome = put({ noteId, kind: command.kind, grade, sessionId: facts.session.id, requestId: owner, sources, ...target, now: at }, command.sentence);
    if (outcome === null) return UNKNOWN;
    if (outcome !== "recorded") return refuse(outcome === "withdrawn" ? "input_closed" : outcome);
    // 지우지 못한 옛 파일은 정리가 지운다.
    if (target.replacing !== null) files.remove(target.replacing);
    return {
      outcome: "ok",
      tool: LEARN,
      did: "saved",
      note_id: noteId,
      grade,
      used_before_merge: grade === "said" && (command.kind === "fact" || command.kind === "rule"),
      expires_on: koreanDay(saidAt + LEARN_RETENTION_MS),
      replaces,
    };
  }

  // 빼기와 표시 거두기가 함께 보는 것: 그 번호가 이미 쓰지 않는 것인가와, 쓸 수 있거나 표시가 남은 줄.
  function lookup(noteId: string, field: "drop" | "unmark", now: number) {
    const [gone, index] = [ledger.peekLearnedGone({ noteIds: [noteId] }), ledger.peekLearned({ now })];
    if (!gone.known || !index.known) return UNKNOWN;
    return gone.value.length > 0 ? refuse("already_gone", field) : { entry: index.value.entries.find((each) => each.noteId === noteId) };
  }

  function drop(noteId: string, facts: ToolCallFacts, now: number): LearnAnswer {
    const found = lookup(noteId, "drop", now);
    if ("outcome" in found) return found;
    const done = ledger.closeLearned({ noteIds: [noteId], cause: "dropped", now });
    if (!done.ok) return UNKNOWN;
    // 쓰지 않는 것도 아닌데 바뀐 줄이 없으면 장부가 모르는 번호다.
    if (done.closed.length === 0) return refuse("unknown_note", "drop");
    // 지우지 못한 파일은 정리가 지운다. 닫힌 줄은 그 전에도 나오지 않는다.
    files.remove(noteId);
    // 병합된 것을 장부가 아직 모를 수 있다.
    const merged = (found.entry?.mergedAt ?? null) !== null || sentencesOf(editionOf(facts))?.has(noteId) === true;
    return { outcome: "ok", tool: LEARN, did: "dropped", note_id: noteId, merged, unmarked: found.entry?.replaces ?? null };
  }

  function unmark(noteId: string, now: number): LearnAnswer {
    const found = lookup(noteId, "unmark", now);
    if ("outcome" in found) return found;
    // 기한이 지났거나 병합 없이 닫힌 줄은 표시가 없으면 장부의 읽기에 나오지 않아 모르는 번호와 갈리지 않는다.
    if (found.entry === undefined) return refuse("unknown_note", "unmark");
    const target = found.entry.replaces;
    if (target === null) return refuse("already_gone", "unmark");
    return ledger.unmarkLearned({ noteId }).ok ? { outcome: "ok", tool: LEARN, did: "unmarked", note_id: noteId, target } : UNKNOWN;
  }

  function list(facts: ToolCallFacts, now: number): LearnAnswer {
    const index = ledger.peekLearned({ now });
    // 사본의 대조를 기다리는 장부는 사본 뒤의 잊기를 모른다.
    if (!index.known || index.value.held) return UNKNOWN;
    const sentences = sentencesOf(editionOf(facts));
    const alive = index.value.entries.flatMap((entry) => {
      const state = stateOf(entry, now);
      return state === "waiting" || state === "merged" ? [{ entry, state }] : [];
    });
    const notes: ListedNote[] = [];
    for (const { entry, state } of alive) {
      if (notes.length === LEARN_LIST_MAX) break;
      // 병합된 문장은 관리자가 고쳤을 수 있어 판의 글이 먼저다.
      let sentence = state === "merged" ? sentences?.get(entry.noteId) : undefined;
      if (sentence === undefined) {
        const read = files.read(entry.noteId);
        if (read.status !== "ok") continue;
        sentence = new TextDecoder().decode(read.bytes);
      }
      notes.push({ note_id: entry.noteId, said_on: koreanDay(entry.saidAt), kind: entry.kind, grade: entry.grade, state, replaces: entry.replaces, sentence });
    }
    // 목록으로만 본 세션도 그 말을 잊으면 바뀌어야 한다.
    served.serve(facts.runId, notes.map(({ note_id }) => note_id));
    return { outcome: "ok", tool: LEARN, did: "listed", notes, not_shown: alive.length - notes.length };
  }

  async function answer(facts: ToolCallFacts, args: unknown, waitedMs: number, connected: () => boolean): Promise<LearnAnswer> {
    const owner = facts.inputJobId;
    if (owner === null) return refuse("not_own_input");
    const nowAt = callClock();
    const now = allowed(facts, owner, nowAt);
    if (typeof now !== "number") return now;
    const command = commandOf(args);
    if ("outcome" in command) return command;
    if (command.op === "save") return save(command, facts, owner, nowAt, now, waitedMs, connected);
    if (command.op === "list") return list(facts, now);
    return command.op === "drop" ? drop(command.noteId, facts, now) : unmark(command.noteId, now);
  }

  const handler: ToolHandler = async (...call): Promise<LearnAnswer> => {
    const answered = await answer(...call).catch(() => UNKNOWN);
    // 둘 다 null이면 모름이다.
    ports.log("learn", { tool: LEARN, did: answered.outcome === "ok" ? answered.did : null, reason: answered.outcome === "refused" ? answered.reason : null });
    return answered;
  };
  return { handlers: Object.freeze({ [LEARN]: handler }), serve: served.serve, served: served.forgotten };
}
