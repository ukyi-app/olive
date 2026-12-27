// 감독 쪽 결과 보관소의 판단(D-78). 작업자 결과의 본문을 장부 밖에 맡아 두고, 장부에는 이 모듈이 낸 참조와 digest만 적게 한다.
// 감독이 스스로 만든 답 글(D-233)과 작업자에게 넘길 질문도 같은 백엔드에 다른 닫힌 머리로 둔다(아래 "감독이 만든 답 글", "작업 질문").
// 바이트를 실제로 두는 곳은 주입받는 백엔드 포트이고, 이 모듈은 무엇을 언제 받아들이고 누구에게 내주는지만 정한다.
//
// 상태를 갖지 않는다. 백엔드가 유일한 상태이고, 시각은 인자로 받는다.
// 틀리는 방향은 늘 닫는 쪽이다.
// - 백엔드가 "넣었다"고 답하기 전에는 참조를 내지 않는다. 모름은 참조 없는 unknown이다(부르는 쪽은 ACK하지 않는다).
// - 본문은 읽기의 성공 답에만 있다. 거절·오류·목록에는 싣지 않는다.
// - 남의 참조와 없는 참조는 같은 답(absent)이다. 소유자가 맞은 뒤에만 판정 포트를 부른다.
// - 포트가 던지거나 정한 꼴 밖의 값을 내면 모름이다. 빈 성공이나 "없음"으로 바꾸지 않는다.
//
// 포트가 동기인 이유: 도구 처리기(tools.ts)의 readResult 포트와 장부가 동기라 같은 흐름에 그대로 끼운다. 또 보관과 장부 기록을
// await 없이 한 흐름에서 하면, 같은 프로세스의 고아 정리(sweepStored)가 그 사이에 끼어 아직 장부에 적히는 중인 본문을 지울 수 없다.
import { createHash } from "node:crypto";
import { canonicalJson, limits, type Result } from "../../contract/v1/index.ts";
import type { Answer } from "./tools.ts";

// ---- 포트 ----

// 키는 이 모듈만 만든다(`result/<UUID>`). 바깥의 경로나 이름이 백엔드에 닿지 않는다.
// 백엔드의 약속:
// - putNew는 원자적이다. 키가 없으면 바이트 전체를 넣고 stored, 있으면 아무것도 바꾸지 않고 exists. 읽는 쪽은 반쯤 넣은 값을 보지 않는다.
// - read는 값 전체, readRange는 [offset, offset + length)를 값의 끝에서 자른 바이트다(끝을 넘으면 짧거나 비어 있다).
// - remove는 키를 지운다. 없으면 absent. keys는 그 접두로 시작하는 지금의 키 전부다.
// - 장애·모름은 unknown이다. 던져도 이 모듈이 unknown으로 옮긴다.
export type BackendRead = { readonly status: "ok"; readonly bytes: Uint8Array } | { readonly status: "absent" } | { readonly status: "unknown" };

export interface ResultBackend {
  putNew(key: string, bytes: Uint8Array): { readonly status: "stored" } | { readonly status: "exists" } | { readonly status: "unknown" };
  read(key: string): BackendRead;
  readRange(key: string, offset: number, length: number): BackendRead;
  remove(key: string): { readonly status: "removed" } | { readonly status: "absent" } | { readonly status: "unknown" };
  has(key: string): { readonly status: "present" } | { readonly status: "absent" } | { readonly status: "unknown" };
  keys(prefix: string): { readonly status: "ok"; readonly keys: readonly string[] } | { readonly status: "unknown" };
  // 최종 이름을 붙이기 전에 끊긴 넣기의 임시 사본(파일 백엔드의 .partial). pendingKeys는 임시 사본이 있는 키 전부, readPendingRange는
  // 그 사본의 [offset, offset + length)다. 없는 백엔드(메모리 등)는 임시 사본이 생기지 않는다. 머리를 보고 지우는 정리(sweepReplies, sweepBriefs, sweepResults)만 쓴다.
  pendingKeys?(prefix: string): { readonly status: "ok"; readonly keys: readonly string[] } | { readonly status: "unknown" };
  readPendingRange?(key: string, offset: number, length: number): BackendRead;
  // 지금까지의 이름 바꿈(넣기·지우기)을 디스크에 내린다(파일 백엔드의 폴더 fsync). 없는 백엔드(메모리 등)는 내릴 것이 없다. 같은
  // 정리들이 시작할 때 부른다: 앞선 지우기가 이름을 지운 뒤 내리지 못하고 끝났으면 그 이름은 목록에 다시 나오지 않는다.
  sync?(): { readonly status: "ok" } | { readonly status: "unknown" };
}

// 판정 포트가 받는 것. 본문·digest·소유자는 넘기지 않는다.
export interface StoredEntry {
  readonly ref: string;
  readonly runId: string;
  readonly storedAt: number;
}

// 지금 이 결과를 내줘도 되는가(만료, 잊기, 정리 대기). 규칙과 그 시계(D-22·O18)는 부르는 쪽이 정한다. 이 모듈은 답만 따른다.
export interface ReadGate {
  readable(entry: StoredEntry): Answer<boolean>;
}

// 이 digest가 현관에 후보로 낸 내용이면 그 내용을 보관한 결과의 참조, 아니면 null(D-80). 이 모듈은 그 자리의 digest를 다시 대조한다.
export interface CandidateGate {
  candidate(digest: string): Answer<{ readonly ref: string } | null>;
}

// ---- 답 ----

export type StoreAnswer =
  // created: false는 같은 실행·같은 digest·같은 소유자가 이미 보관돼 있던 것이다(중단 뒤 재보관).
  | { readonly status: "stored"; readonly ref: string; readonly created: boolean }
  // 같은 실행에 다른 digest나 다른 소유자가 이미 있다. 앞의 것은 그대로다.
  | { readonly status: "conflict" }
  | { readonly status: "rejected"; readonly reason: "invalid_input" | "too_large" | "digest_mismatch" }
  | { readonly status: "unknown" };

export type ReadAnswer =
  // digest는 실행기가 보고한 값이다. 비밀을 가려 보관한 결과의 bytes는 그 digest의 바이트가 아니다(가린 본문의 digest와 대조를 마친 것이다).
  | { readonly status: "ok"; readonly digest: string; readonly total: number; readonly offset: number; readonly bytes: Uint8Array }
  // 없음, 남의 것, 지운 것, 그 digest의 내용이 아닌 것.
  | { readonly status: "absent" }
  // 판정 포트가 막았다(만료·잊기·정리 대기).
  | { readonly status: "closed" }
  | { readonly status: "corrupt" }
  | { readonly status: "invalid" }
  | { readonly status: "unknown" };

export type CandidateAnswer =
  | { readonly status: "ok"; readonly total: number; readonly offset: number; readonly bytes: Uint8Array }
  // 후보가 아님, 없음, 지금 내줄 수 없음. 장애가 아니라 답할 수 없다는 확정이다.
  | { readonly status: "unavailable" }
  | { readonly status: "corrupt" }
  | { readonly status: "invalid" }
  | { readonly status: "unknown" };

export type ListedEntry =
  | { readonly ref: string; readonly state: "stored"; readonly runId: string; readonly storedAt: number }
  // 감독이 만든 답 글 기록(v2 머리, D-233). 작업자 결과가 아니라 작업자 쪽 읽기·고아 정리의 대상이 아니다. 정리는 sweepReplies가 한다.
  | { readonly ref: string; readonly state: "reply"; readonly outputJobId: string; readonly storedAt: number; readonly expiresAt: number }
  // 작업자에게 넘길 질문(v3 머리). 정리는 sweepBriefs가 한다.
  | { readonly ref: string; readonly state: "brief"; readonly storedAt: number; readonly expiresAt: number }
  // 머리를 해석할 수 없는 기록.
  | { readonly ref: string; readonly state: "damaged" }
  // 머리를 읽지 못했다(장애).
  | { readonly ref: string; readonly state: "unknown" };

export type ListAnswer = { readonly status: "ok"; readonly entries: readonly ListedEntry[] } | { readonly status: "unknown" };
export type DeleteAnswer = { readonly status: "deleted" } | { readonly status: "absent" } | { readonly status: "invalid" } | { readonly status: "unknown" };
export type SweepAnswer =
  // deleted: 지웠고 없음을 확인했다. failed: 지우려 했으나 없음을 확인하지 못했다.
  // unverified: 보관 시각을 확인하지 못해(머리를 못 읽음·덜 읽힘·꼴이 틀림) 지우지 않고 남겼다. 정리된 것이 아니라 사람이 볼 것이다.
  | { readonly status: "ok"; readonly deleted: readonly string[]; readonly failed: readonly string[]; readonly unverified: readonly string[] }
  | { readonly status: "invalid" }
  | { readonly status: "unknown" };

// ---- 꼴 ----

// 실행 ID·소유자(논리 요청 ID)는 장부의 UUID, digest는 계약 v1의 sha256 꼴이다.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
// 참조는 장부 storedRef의 꼴(<저장소 이름>/<UUID>)이고 저장소 이름은 results다. 백엔드 키는 참조와 다른 접두를 쓴다.
const REF = /^results\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const KEY_PREFIX = "result/";
const KEY = /^result\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const HEAD_LENGTH_BYTES = 4;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
const hasOnly = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const isCount = (value: unknown, min: number): value is number => Number.isSafeInteger(value) && (value as number) >= min;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const sha256Text = (text: string) => sha256(new TextEncoder().encode(text));

// 결과의 본문 바이트: 계약 v1 정규 직렬화의 UTF-8. 이 바이트의 SHA-256이 계약의 resultDigest(장부 resultDigest)와 같다.
export function resultBody(result: Result): Uint8Array {
  return new TextEncoder().encode(canonicalJson(result));
}

// 실행 하나의 자리. 실행 ID의 SHA-256 앞 128비트를 UUIDv8 꼴로 쓴다.
// - 같은 실행을 다시 보관하면 색인 없이 같은 자리를 찾고, 덮어쓰지 않는 넣기 한 번으로 "한 벌"과 "충돌"이 갈린다.
// - 실행 ID를 아는 쪽은 참조를 계산할 수 있다(예측 가능). 실행 ID는 장부와 봉투에 있는 비밀이 아닌 값이고, 읽기는 소유자와
//   판정 포트를 다시 보므로 참조만으로는 읽히지 않는다. 난수 참조는 재보관 때 같은 참조를 찾을 색인이 따로 있어야 한다.
// - 참조에는 본문·digest·소유자가 들어가지 않는다. 자리의 내용은 지우기 전까지 바뀌지 않고, 읽기는 장부의 digest를 함께 받아 대조한다.
function slotOf(runId: string): string {
  return slotFrom(`olive/result-store/v1/slot\u0000${runId}`);
}
function slotFrom(domainAndId: string): string {
  const hex = sha256Text(domainAndId).slice(0, 32);
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
const refOf = (slot: string) => `results/${slot}`;
const keyOf = (slot: string) => `${KEY_PREFIX}${slot}`;
// 소유자는 원래 값 대신 이 값으로 둔다. 백엔드 사본만으로 어느 요청의 결과인지 바로 읽히지 않게 한다.
export const ownerTagOf = (owner: string) => sha256Text(`olive/result-store/v1/owner\u0000${owner}`);

// ---- 기록의 바이트 ----

// [머리 길이 4바이트(빅엔디언)][머리: 정규 JSON][본문]. 목록은 머리 길이 필드만큼만 조각으로 읽는다.
// 길이 필드가 맞으면 본문에 닿지 않는다. 길이 필드가 손상돼 크면 내부 읽기가 본문 앞부분까지 받을 수 있다.
// 어느 쪽이든 목록의 답에는 참조·상태와, 머리를 해석한 기록의 실행·보관 시각만 싣는다.
// digest는 실행기가 보고한 결과의 digest다. v1은 보고한 본문 그대로라 본문의 digest와 같고, v4는 비밀을 가린 본문이라 bodyDigest가 따로 있다.
interface PlainHead {
  readonly v: 1;
  readonly run: string;
  readonly owner: string;
  readonly digest: string;
  readonly storedAt: number;
  readonly size: number;
}
interface MaskedHead extends Omit<PlainHead, "v"> {
  readonly v: 4;
  readonly bodyDigest: string;
}
type Head = PlainHead | MaskedHead;
const HEAD_KEYS = ["digest", "owner", "run", "size", "storedAt", "v"];
const MASKED_HEAD_KEYS = [...HEAD_KEYS, "bodyDigest"];
const bodyDigestOf = (head: Head) => (head.v === 4 ? head.bodyDigest : head.digest);

function encodeRecord(head: Head | ReplyHead | BriefHead, body: Uint8Array): Uint8Array {
  const headBytes = new TextEncoder().encode(canonicalJson(head));
  const out = new Uint8Array(HEAD_LENGTH_BYTES + headBytes.length + body.length);
  new DataView(out.buffer).setUint32(0, headBytes.length);
  out.set(headBytes, HEAD_LENGTH_BYTES);
  out.set(body, HEAD_LENGTH_BYTES + headBytes.length);
  return out;
}

function headLength(bytes: Uint8Array): number | null {
  if (bytes.length < HEAD_LENGTH_BYTES) return null;
  return new DataView(bytes.buffer, bytes.byteOffset, HEAD_LENGTH_BYTES).getUint32(0);
}

function parseHead(bytes: Uint8Array): Head | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!isPlainObject(value) || (value.v !== 1 && value.v !== 4)) return null;
  const keys = value.v === 4 ? MASKED_HEAD_KEYS : HEAD_KEYS;
  if (Object.keys(value).length !== keys.length || !hasOnly(value, keys)) return null;
  if (value.v === 4 && !matches(value.bodyDigest, SHA256)) return null;
  if (!matches(value.run, UUID) || !matches(value.owner, SHA256) || !matches(value.digest, SHA256)) return null;
  if (!isCount(value.storedAt, 0) || !isCount(value.size, 1) || (value.size as number) > limits.RESULT_MAX_BYTES) return null;
  return value as unknown as Head;
}

interface StoredRecord {
  readonly head: Head;
  readonly body: Uint8Array;
}

// 머리와 그 뒤의 바이트를 가른다. 본문의 길이는 보지 않는다(소유자를 먼저 확인해야 하는 읽기가 쓴다).
function splitWith<H>(bytes: Uint8Array, parse: (head: Uint8Array) => H | null): { readonly head: H; readonly body: Uint8Array } | null {
  const length = headLength(bytes);
  if (length === null || HEAD_LENGTH_BYTES + length > bytes.length) return null;
  const head = parse(bytes.subarray(HEAD_LENGTH_BYTES, HEAD_LENGTH_BYTES + length));
  if (head === null) return null;
  return { head, body: bytes.subarray(HEAD_LENGTH_BYTES + length) };
}
// 작업자 결과(v1·v4 머리)만 가른다. 답 글 기록(v2 머리)은 null이라 작업자 쪽 읽기에는 남의 것·없는 것과 같다.
const splitRecord = (bytes: Uint8Array): StoredRecord | null => splitWith(bytes, parseHead);

// 머리와 본문을 가른다. 본문의 길이가 머리와 다르면 null(잘린 기록).
function decodeRecord(bytes: Uint8Array): StoredRecord | null {
  const record = splitRecord(bytes);
  return record !== null && record.body.length === record.head.size ? record : null;
}

// 본문이 머리의 길이와 digest 그대로인가(잘림·바뀜).
const intactBody = (record: StoredRecord) => record.body.length === record.head.size && sha256(record.body) === bodyDigestOf(record.head);

const sameHead = (a: Head, b: Head) =>
  a.v === b.v && a.run === b.run && a.owner === b.owner && a.digest === b.digest && a.storedAt === b.storedAt && a.size === b.size && bodyDigestOf(a) === bodyDigestOf(b);

// ---- 포트 호출 ----

// 던지거나 정한 꼴 밖이면 unknown이다.
function backendRead(call: () => unknown): BackendRead {
  try {
    const answer = call();
    if (isPlainObject(answer)) {
      if (answer.status === "ok" && answer.bytes instanceof Uint8Array) return { status: "ok", bytes: answer.bytes };
      if (answer.status === "absent") return { status: "absent" };
    }
  } catch {
    // 아래의 unknown으로 옮긴다.
  }
  return { status: "unknown" };
}

function backendStatus<S extends string>(call: () => unknown, allowed: readonly S[]): S | "unknown" {
  try {
    const answer = call();
    if (isPlainObject(answer) && (allowed as readonly unknown[]).includes(answer.status)) return answer.status as S;
  } catch {
    // 아래의 unknown으로 옮긴다.
  }
  return "unknown";
}

function askReadable(gate: ReadGate, entry: StoredEntry): boolean | "unknown" {
  try {
    const answer: unknown = gate.readable(entry);
    if (isPlainObject(answer) && answer.known === true && typeof answer.value === "boolean") return answer.value;
  } catch {
    // 아래의 unknown으로 옮긴다.
  }
  return "unknown";
}

function askCandidate(gate: CandidateGate, digest: string): string | null | "unknown" {
  try {
    const answer: unknown = gate.candidate(digest);
    if (!isPlainObject(answer) || answer.known !== true || !Object.hasOwn(answer, "value")) return "unknown";
    if (answer.value === null) return null;
    if (isPlainObject(answer.value) && matches(answer.value.ref, REF)) return answer.value.ref;
  } catch {
    // 아래의 unknown으로 옮긴다.
  }
  return "unknown";
}

const entryOf = (slot: string, head: Head): StoredEntry => ({ ref: refOf(slot), runId: head.run, storedAt: head.storedAt });

// 조각: 위치가 본문 안이어야 하고, 길이는 끝에서 자른다. 돌려주는 바이트는 그 길이만 한 새 메모리의 사본이다.
// 백엔드가 Buffer를 내줄 수 있는데, Buffer의 slice는 사본이 아니라 같은 메모리의 창이라 쓰지 않는다.
function slice(body: Uint8Array, offset: number, length: number): Uint8Array | null {
  if (offset >= body.length) return null;
  const end = Math.min(body.length, offset + length);
  const out = new Uint8Array(end - offset);
  out.set(body.subarray(offset, end));
  return out;
}

// ---- 보관 ----

export interface StoreInput {
  readonly runId: string;
  // 이 결과를 낸 실행의 소유자(논리 요청 ID).
  readonly owner: string;
  readonly digest: string;
  readonly body: Uint8Array;
  // 비밀을 가려 보고한 본문과 달라진 본문. 있으면 body는 digest 대조에만 쓰고 이것만 백엔드에 넘긴다.
  readonly masked?: Uint8Array;
  readonly now: number;
}

// 본문을 보관하고 참조를 낸다. stored가 아니면 부르는 쪽은 장부에 적지 않고 ACK하지 않는다.
// 비밀 검사는 하지 않는다. 보고를 받는 쪽은 검사를 거치는 storeScanned(result-release.ts)로 부른다.
export function storeResult(backend: ResultBackend, input: StoreInput): StoreAnswer {
  if (!isPlainObject(input) || !hasOnly(input, ["runId", "owner", "digest", "body", "masked", "now"])) return { status: "rejected", reason: "invalid_input" };
  const { runId, owner, digest, body: given, masked, now } = input;
  if (!matches(runId, UUID) || !matches(owner, UUID) || !matches(digest, SHA256) || !isCount(now, 0)) return { status: "rejected", reason: "invalid_input" };
  if (!(given instanceof Uint8Array) || given.length === 0) return { status: "rejected", reason: "invalid_input" };
  if (masked !== undefined && (!(masked instanceof Uint8Array) || masked.length === 0)) return { status: "rejected", reason: "invalid_input" };
  if (given.length > limits.RESULT_MAX_BYTES || (masked !== undefined && masked.length > limits.RESULT_MAX_BYTES)) return { status: "rejected", reason: "too_large" };
  // 사본에서 digest를 다시 계산하고, 넣는 것도 그 사본이다.
  const reported = given.slice();
  if (sha256(reported) !== digest) return { status: "rejected", reason: "digest_mismatch" };
  const body = masked === undefined ? reported : masked.slice();

  const slot = slotOf(runId);
  const key = keyOf(slot);
  const plain: PlainHead = { v: 1, run: runId, owner: ownerTagOf(owner), digest, storedAt: now, size: body.length };
  const head: Head = masked === undefined ? plain : { ...plain, v: 4, bodyDigest: sha256(body) };
  const put = backendStatus(() => backend.putNew(key, encodeRecord(head, body)), ["stored", "exists"] as const);
  if (put === "unknown") return { status: "unknown" };

  // 넣었다·이미 있다는 답만으로는 참조를 내지 않는다. 같은 자리를 다시 읽어 온전한 기록이 보일 때만 낸다.
  const check = backendRead(() => backend.read(key));
  const record = check.status === "ok" ? decodeRecord(check.bytes) : null;
  if (put === "stored") {
    // 방금 넣은 그대로(머리 전부와 본문)여야 한다. 아니면 참조 없는 unknown이고, 넣은 것을 지워 본다.
    // 지우기의 답은 이 답을 바꾸지 않는다. 남은 기록은 같은 실행의 재보관에서 unknown으로 걸리고, 머리가 온전하면 고아 정리가 기한 뒤 지운다.
    if (record !== null && sameHead(record.head, head) && intactBody(record)) return { status: "stored", ref: refOf(slot), created: true };
    backendStatus(() => backend.remove(key), ["removed", "absent"] as const);
    return { status: "unknown" };
  }

  // 이미 있는 자리: 그 기록이 온전하고 같은 내용이어야 같은 참조로 답한다. 손상된 자리는 "보관됨"을 입증하지 못한다.
  // 앞선 보관이 낸 참조가 장부에 적혔을 수 있는 자리라 여기서는 지우지 않는다.
  if (record === null || record.head.run !== runId || !intactBody(record)) return { status: "unknown" };
  // 같은 결과인지는 보고한 digest로만 가른다. 가린 본문은 검사 규칙이 바뀌면 달라질 수 있어 재전송의 대조에 쓰지 않는다.
  if (record.head.digest !== digest || record.head.owner !== head.owner) return { status: "conflict" };
  return { status: "stored", ref: refOf(slot), created: false };
}

// ---- 읽기 ----

export interface ReadInput {
  readonly ref: string;
  // 부르는 쪽의 인증된 문맥에서 온 소유자. 보관 때의 소유자와 같아야 한다.
  readonly owner: string;
  // 장부가 이 참조와 함께 적은 결과 digest. 자리의 내용이 이 digest일 때만 내준다.
  readonly digest: string;
  readonly range?: { readonly offset: number; readonly length: number };
}

// 순서: 꼴 → 기록 → 소유자 → 자리·digest → 판정 포트 → 본문 대조 → 조각.
export function readStored(ports: { readonly backend: ResultBackend; readonly gate: ReadGate }, input: ReadInput): ReadAnswer {
  if (!isPlainObject(input) || !hasOnly(input, ["ref", "owner", "digest", "range"])) return { status: "invalid" };
  const ref = matches(input.ref, REF) ? REF.exec(input.ref) : null;
  if (ref === null || !matches(input.owner, UUID) || !matches(input.digest, SHA256)) return { status: "invalid" };
  const range = input.range;
  if (range !== undefined && (!isPlainObject(range) || !hasOnly(range, ["offset", "length"]) || !isCount(range.offset, 0) || !isCount(range.length, 1))) {
    return { status: "invalid" };
  }
  const slot = ref[1] as string;

  const got = backendRead(() => ports.backend.read(keyOf(slot)));
  if (got.status !== "ok") return got;
  // 소유자를 먼저 본다. 머리를 해석하지 못해 소유자를 확인할 수 없는 기록은 남의 참조·없는 참조와 같은 absent다.
  // corrupt는 소유자가 확인된 뒤에만 답한다. 그 전에 답하면 그 자리에 기록이 있음이 드러난다. 손상의 진단은 listStored(damaged)가 맡는다.
  const record = splitRecord(got.bytes);
  if (record === null || record.head.owner !== ownerTagOf(input.owner)) return { status: "absent" };
  if (slotOf(record.head.run) !== slot) return { status: "corrupt" };
  if (record.head.digest !== input.digest) return { status: "absent" };

  const readable = askReadable(ports.gate, entryOf(slot, record.head));
  if (readable === "unknown") return { status: "unknown" };
  if (!readable) return { status: "closed" };
  if (!intactBody(record)) return { status: "corrupt" };

  const offset = range?.offset ?? 0;
  const bytes = slice(record.body, offset, range?.length ?? record.body.length);
  if (bytes === null) return { status: "invalid" };
  return { status: "ok", digest: record.head.digest, total: record.body.length, offset, bytes };
}

// ---- digest로 읽기(현관 후보, D-80) ----

export interface CandidateInput {
  readonly digest: string;
  readonly offset: number;
  readonly length: number;
  // 조각과 후보 내용 전체의 상한. 숫자는 부르는 쪽(현관 계약)이 정한다.
  readonly maxChunkBytes: number;
  readonly maxContentBytes: number;
}

// 후보 판정이 허락한 digest만 읽는다. 소유자는 보지 않는다(현관은 소유자가 아니다). 대신 판정 포트 둘이 모두 허락해야 한다.
export function readCandidate(
  ports: { readonly backend: ResultBackend; readonly gate: ReadGate; readonly candidates: CandidateGate },
  input: CandidateInput,
): CandidateAnswer {
  if (!isPlainObject(input) || !hasOnly(input, ["digest", "offset", "length", "maxChunkBytes", "maxContentBytes"])) return { status: "invalid" };
  const { digest, offset, length, maxChunkBytes, maxContentBytes } = input;
  if (!matches(digest, SHA256) || !isCount(maxChunkBytes, 1) || !isCount(maxContentBytes, 1) || maxChunkBytes > maxContentBytes) return { status: "invalid" };
  if (!isCount(offset, 0) || offset >= maxContentBytes || !isCount(length, 1) || length > maxChunkBytes) return { status: "invalid" };

  const candidate = askCandidate(ports.candidates, digest);
  if (candidate === "unknown") return { status: "unknown" };
  if (candidate === null) return { status: "unavailable" };
  const slot = (REF.exec(candidate) as RegExpExecArray)[1] as string;

  const got = backendRead(() => ports.backend.read(keyOf(slot)));
  if (got.status === "absent") return { status: "unavailable" };
  if (got.status !== "ok") return { status: "unknown" };
  const record = decodeRecord(got.bytes);
  if (record === null || slotOf(record.head.run) !== slot) return { status: "corrupt" };
  // 판정 포트가 다른 내용의 자리를 가리켰다. 그 바이트를 내주지 않는다.
  if (record.head.digest !== digest) return { status: "unknown" };
  // 가려서 보관한 결과에는 그 digest의 바이트가 없다. 손상이 아니라 줄 수 없음이 확정된 것이다.
  if (record.head.v === 4) return { status: "unavailable" };

  const readable = askReadable(ports.gate, entryOf(slot, record.head));
  if (readable === "unknown") return { status: "unknown" };
  if (!readable) return { status: "unavailable" };
  if (sha256(record.body) !== digest) return { status: "corrupt" };
  if (record.body.length > maxContentBytes) return { status: "unavailable" };

  const bytes = slice(record.body, offset, length);
  if (bytes === null) return { status: "invalid" };
  return { status: "ok", total: record.body.length, offset, bytes };
}

// 그 참조의 자리에 기록이 있는가. 읽기(readStored, readBrief)는 머리가 깨져 소유자를 확인할 수 없는 기록도 없는 것과 같은 absent로 답한다.
// 그 참조의 주인을 장부로 이미 확인한 감독 안의 코드가 손상과 없음을 가를 때만 쓴다: 다른 쪽에 이 답을 주면 남의 기록이 있음이 드러난다.
export function slotStatus(backend: ResultBackend, ref: string): "present" | "absent" | "unknown" {
  const match = matches(ref, REF) ? REF.exec(ref) : null;
  return match === null ? "unknown" : backendStatus(() => backend.has(keyOf(match[1] as string)), ["present", "absent"] as const);
}

// ---- 지우기와 정리 ----

// 잊기·만료의 집행. 지운 뒤 다시 물어 없음을 확인해야 deleted다.
export function deleteStored(backend: ResultBackend, ref: string): DeleteAnswer {
  const match = matches(ref, REF) ? REF.exec(ref) : null;
  if (match === null) return { status: "invalid" };
  return removeSlot(backend, match[1] as string);
}

function removeSlot(backend: ResultBackend, slot: string): DeleteAnswer {
  const key = keyOf(slot);
  const removed = backendStatus(() => backend.remove(key), ["removed", "absent"] as const);
  if (removed === "unknown") return { status: "unknown" };
  const left = backendStatus(() => backend.has(key), ["present", "absent"] as const);
  if (left !== "absent") return { status: "unknown" };
  return removed === "removed" ? { status: "deleted" } : { status: "absent" };
}

// 보관한 것의 목록. 참조·실행·보관 시각만 싣는다(본문·digest·소유자 없음). 이 모듈의 키 꼴이 아닌 키는 건너뛴다.
export function listStored(backend: ResultBackend): ListAnswer {
  let keys: unknown;
  try {
    const answer: unknown = backend.keys(KEY_PREFIX);
    if (!isPlainObject(answer) || answer.status !== "ok" || !Array.isArray(answer.keys)) return { status: "unknown" };
    keys = answer.keys;
  } catch {
    return { status: "unknown" };
  }
  const entries: ListedEntry[] = [];
  for (const key of keys as unknown[]) {
    const match = matches(key, KEY) ? KEY.exec(key) : null;
    if (match === null) continue;
    const slot = match[1] as string;
    const entry = listedEntry(backend, key as string, slot);
    if (entry !== null) entries.push(entry);
  }
  return { status: "ok", entries };
}

function listedEntry(backend: ResultBackend, key: string, slot: string): ListedEntry | null {
  const ref = refOf(slot);
  const prefix = backendRead(() => backend.readRange(key, 0, HEAD_LENGTH_BYTES));
  if (prefix.status === "absent") return null;
  if (prefix.status !== "ok") return { ref, state: "unknown" };
  const length = headLength(prefix.bytes);
  if (length === null || prefix.bytes.length !== HEAD_LENGTH_BYTES) return { ref, state: "damaged" };
  const headBytes = backendRead(() => backend.readRange(key, HEAD_LENGTH_BYTES, length));
  if (headBytes.status === "absent") return null;
  if (headBytes.status !== "ok") return { ref, state: "unknown" };
  const whole = headBytes.bytes.length === length;
  const head = whole ? parseHead(headBytes.bytes) : null;
  if (head !== null) return slotOf(head.run) === slot ? { ref, state: "stored", runId: head.run, storedAt: head.storedAt } : { ref, state: "damaged" };
  const brief = whole ? parseBriefHead(headBytes.bytes) : null;
  if (brief !== null) return briefSlotOf(brief.request_tag, brief.digest) === slot ? { ref, state: "brief", storedAt: brief.stored_at, expiresAt: brief.expires_at } : { ref, state: "damaged" };
  const reply = whole ? parseReplyHead(headBytes.bytes) : null;
  if (reply === null || replySlotOf(reply.output_job_id) !== slot) return { ref, state: "damaged" };
  return { ref, state: "reply", outputJobId: reply.output_job_id, storedAt: reply.stored_at, expiresAt: reply.expires_at };
}

export interface SweepInput {
  // 장부에 적힌 결과 참조 전부. 이 안의 것은 나이와 상관없이 지우지 않는다.
  readonly keep: readonly string[];
  // 이 시각보다 먼저 보관된 것만 지운다. 기한의 길이는 부르는 쪽이 정한다.
  readonly before: number;
  // keep을 낸 장부가 생긴 시각. 이보다 먼저 보관된 것은 다른 장부가 적은 결과일 수 있어 지우지 않고 unverified에 남긴다. 없으면 가리지 않는다.
  readonly since?: number;
}

// 장부에 없고 보관 시각이 기한보다 앞선 것으로 확인된 기록(보관 뒤 장부에 적히지 못한 고아)만 지운다.
// 머리를 읽지 못했거나 덜 읽혔거나 꼴이 틀려 보관 시각을 모르는 기록은 유예 안의 본문일 수 있으므로 지우지 않고 unverified에 남긴다.
// 목록을 못 읽으면 아무것도 지우지 않는다.
export function sweepStored(backend: ResultBackend, input: SweepInput): SweepAnswer {
  if (!isPlainObject(input) || !hasOnly(input, ["keep", "before", "since"]) || !Array.isArray(input.keep) || !isCount(input.before, 0)) return { status: "invalid" };
  const since = input.since ?? 0;
  if (!isCount(since, 0)) return { status: "invalid" };
  if (!input.keep.every((ref) => matches(ref, REF))) return { status: "invalid" };
  const keep = new Set<string>(input.keep);
  const listed = listStored(backend);
  if (listed.status !== "ok") return { status: "unknown" };
  const deleted: string[] = [];
  const failed: string[] = [];
  const unverified: string[] = [];
  for (const entry of listed.entries) {
    // 답 글과 질문 기록은 장부의 결과 참조 목록에 없지만 고아가 아니다(근거와 정리가 따로 있다). 지우지도, 사람이 볼 것으로 세지도 않는다.
    if (keep.has(entry.ref) || entry.state === "reply" || entry.state === "brief") continue;
    if (entry.state !== "stored" || entry.storedAt < since) {
      unverified.push(entry.ref);
      continue;
    }
    if (entry.storedAt >= input.before) continue;
    const removed = removeSlot(backend, (REF.exec(entry.ref) as RegExpExecArray)[1] as string);
    if (removed.status === "deleted" || removed.status === "absent") deleted.push(entry.ref);
    else failed.push(entry.ref);
  }
  return { status: "ok", deleted, failed, unverified };
}

// ---- 감독이 만든 답 글(D-233) ----
//
// 감독이 스스로 만든 답 글 후보(B-F04 바이트)도 같은 백엔드·같은 키 꼴(result/<UUID>)에 두되 머리는 따로 닫힌 v2다. 작업자 쪽 읽기
// (readStored·readCandidate)는 v2 머리를 해석하지 않아 남의 것·없는 것과 같고, 목록은 reply로 따로 내며 sweepStored는 지우지 않는다.
// - 자리는 출력 job_id에서 작업자 자리와 다른 도메인 문자열로 유도한다. 같은 UUID를 실행 ID로 쓴 작업자 자리와 겹치지 않는다.
// - 입력 표식(input_tag)은 그 답 글이 답하는 입력(입력 job_id)의 표식이다. 읽기는 장부 등록의 입력과 이 표식을 다시 대조한다.
// - 기한(expires_at)은 머리에 적고 바뀌지 않는다. 같은 자리에 다시 넣어도 앞의 기한 그대로다(같은 기한이 아니면 conflict).
// 등록(장부 판 17)과 그 기한·입력의 판정은 부르는 쪽이 한다. 이 모듈은 머리의 종류·자리·소유·digest·기한·본문을 대조한다.

// 감독이 만드는 답 글 바이트의 상한(기록 머리 제외). 결과 보관소의 작업자 결과 상한(RESULT_MAX_BYTES)과 같은 값이라 같은 기록 상한에 든다.
export const REPLY_MAX_BYTES = 16_384;

interface ReplyHead {
  readonly v: 2;
  readonly kind: "supervisor_reply";
  readonly output_job_id: string;
  readonly input_tag: string;
  readonly digest: string;
  readonly size: number;
  readonly stored_at: number;
  readonly expires_at: number;
}
const REPLY_HEAD_KEYS = ["digest", "expires_at", "input_tag", "kind", "output_job_id", "size", "stored_at", "v"];

const replySlotOf = (outputJobId: string) => slotFrom(`olive/result-store/v2/supervisor-reply-slot\u0000${outputJobId}`);
const replyInputTagOf = (inputJobId: string) => sha256Text(`olive/result-store/v2/supervisor-reply-input\u0000${inputJobId}`);

function parseReplyHead(bytes: Uint8Array): ReplyHead | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!isPlainObject(value) || Object.keys(value).length !== REPLY_HEAD_KEYS.length || !hasOnly(value, REPLY_HEAD_KEYS)) return null;
  if (value.v !== 2 || value.kind !== "supervisor_reply" || !matches(value.output_job_id, UUID) || !matches(value.input_tag, SHA256) || !matches(value.digest, SHA256)) return null;
  if (!isCount(value.size, 1) || (value.size as number) > REPLY_MAX_BYTES || !isCount(value.stored_at, 0) || !isCount(value.expires_at, 1)) return null;
  if ((value.expires_at as number) <= (value.stored_at as number)) return null;
  return value as unknown as ReplyHead;
}

const splitReply = (bytes: Uint8Array) => splitWith(bytes, parseReplyHead);

const sameReplyHead = (a: ReplyHead, b: ReplyHead) =>
  a.output_job_id === b.output_job_id && a.input_tag === b.input_tag && a.digest === b.digest && a.size === b.size && a.stored_at === b.stored_at && a.expires_at === b.expires_at;

export interface ReplyStoreInput {
  // 이 답 글을 실을 출력의 job_id(송신기가 정한 값). 자리가 여기서 나온다.
  readonly outputJobId: string;
  // 이 답 글이 답하는 입력(현관 input_submit의 job_id).
  readonly inputJobId: string;
  readonly digest: string;
  readonly body: Uint8Array;
  readonly now: number;
  // 등록 기한. now보다 뒤여야 한다.
  readonly expiresAt: number;
}

// 답 글을 보관하고 참조를 낸다. 넣은 뒤(또는 이미 있던 것을) 다시 읽어 머리 전부와 본문이 맞을 때만 낸다.
// created: false는 같은 출력·입력·digest·기한의 답 글이 이미 있던 것이다. 다른 내용·기한이거나 다른 종류(작업자 결과)가 그 자리에
// 있으면 conflict이고 덮거나 지우지 않는다.
export function storeReply(backend: ResultBackend, input: ReplyStoreInput): StoreAnswer {
  if (!isPlainObject(input) || !hasOnly(input, ["outputJobId", "inputJobId", "digest", "body", "now", "expiresAt"])) return { status: "rejected", reason: "invalid_input" };
  const { outputJobId, inputJobId, digest, body: given, now, expiresAt } = input;
  if (!matches(outputJobId, UUID) || !matches(inputJobId, UUID) || !matches(digest, SHA256) || !isCount(now, 0) || !isCount(expiresAt, 1) || expiresAt <= now) {
    return { status: "rejected", reason: "invalid_input" };
  }
  if (!(given instanceof Uint8Array) || given.length === 0) return { status: "rejected", reason: "invalid_input" };
  if (given.length > REPLY_MAX_BYTES) return { status: "rejected", reason: "too_large" };
  const body = given.slice();
  if (sha256(body) !== digest) return { status: "rejected", reason: "digest_mismatch" };

  const slot = replySlotOf(outputJobId);
  const key = keyOf(slot);
  const head: ReplyHead = { v: 2, kind: "supervisor_reply", output_job_id: outputJobId, input_tag: replyInputTagOf(inputJobId), digest, size: body.length, stored_at: now, expires_at: expiresAt };
  const put = backendStatus(() => backend.putNew(key, encodeRecord(head, body)), ["stored", "exists"] as const);
  if (put === "unknown") return { status: "unknown" };

  const check = backendRead(() => backend.read(key));
  if (check.status !== "ok") {
    if (put === "stored") backendStatus(() => backend.remove(key), ["removed", "absent"] as const);
    return { status: "unknown" };
  }
  const record = splitReply(check.bytes);
  if (put === "stored") {
    // 방금 넣은 그대로여야 한다. 아니면 넣은 것을 지워 보고 참조 없는 unknown이다(이 호출이 만든 자리라 지워도 된다).
    if (record !== null && sameReplyHead(record.head, head) && record.body.length === head.size && sha256(record.body) === digest) return { status: "stored", ref: refOf(slot), created: true };
    backendStatus(() => backend.remove(key), ["removed", "absent"] as const);
    return { status: "unknown" };
  }

  // 이미 있는 자리는 지우지 않는다: 앞선 보관이 낸 참조가 장부에 등록됐을 수 있다.
  // 작업자 결과가 그 자리에 있으면 다른 종류의 충돌이다. 어느 머리로도 해석되지 않으면 보관됨을 입증하지 못한다.
  if (record === null) return splitRecord(check.bytes) !== null ? { status: "conflict" } : { status: "unknown" };
  if (record.head.output_job_id !== outputJobId || record.body.length !== record.head.size || sha256(record.body) !== record.head.digest) return { status: "unknown" };
  if (record.head.input_tag !== head.input_tag || record.head.digest !== digest || record.head.expires_at !== expiresAt) return { status: "conflict" };
  return { status: "stored", ref: refOf(slot), created: false };
}

export interface ReplyReadInput {
  // 장부 등록(판 17)의 자리·출력·입력·digest와 그 등록이 닫히는 시각(min(등록 기한, 입력의 원문 만료)).
  readonly ref: string;
  readonly outputJobId: string;
  readonly inputJobId: string;
  readonly digest: string;
  readonly closesAt: number;
  // 판정에 쓴 장부 시각. 정각부터 닫힌다.
  readonly now: number;
  readonly offset: number;
  readonly length: number;
  readonly maxChunkBytes: number;
  readonly maxContentBytes: number;
}

// 등록된 답 글 하나의 조각(현관 후보 조회의 자체 갈래). 기한이 지났거나 파일이 없거나 온전한 기록이 다른 입력의 것이면 unavailable,
// 등록과 머리의 종류·자리·출력·digest가 어긋나거나 본문이 바뀌었으면 corrupt, 백엔드를 모르면 unknown이다. 머리의 기한과 등록의 기한 중
// 이른 쪽에서 닫는다. 다른 입력의 기록은 손상이 아니라 이 입력으로는 줄 수 없음이다(그 입력의 답 글이 따로 온전하다).
export function readReply(backend: ResultBackend, input: ReplyReadInput): CandidateAnswer {
  const keys = ["ref", "outputJobId", "inputJobId", "digest", "closesAt", "now", "offset", "length", "maxChunkBytes", "maxContentBytes"];
  if (!isPlainObject(input) || !hasOnly(input, keys)) return { status: "invalid" };
  const { ref, outputJobId, inputJobId, digest, closesAt, now, offset, length, maxChunkBytes, maxContentBytes } = input;
  const match = matches(ref, REF) ? REF.exec(ref) : null;
  if (match === null || !matches(outputJobId, UUID) || !matches(inputJobId, UUID) || !matches(digest, SHA256) || !isCount(closesAt, 0) || !isCount(now, 0)) return { status: "invalid" };
  if (!isCount(maxChunkBytes, 1) || !isCount(maxContentBytes, 1) || maxChunkBytes > maxContentBytes) return { status: "invalid" };
  if (!isCount(offset, 0) || offset >= maxContentBytes || !isCount(length, 1) || length > maxChunkBytes) return { status: "invalid" };
  const slot = match[1] as string;
  // 등록의 자리가 그 출력의 자리가 아니면 장부가 틀렸다. 다른 자리의 바이트를 내주지 않는다.
  if (slot !== replySlotOf(outputJobId)) return { status: "corrupt" };
  if (closesAt <= now) return { status: "unavailable" };

  const got = backendRead(() => backend.read(keyOf(slot)));
  if (got.status === "absent") return { status: "unavailable" };
  if (got.status !== "ok") return { status: "unknown" };
  const record = splitReply(got.bytes);
  if (record === null) return { status: "corrupt" };
  const head = record.head;
  if (head.output_job_id !== outputJobId || head.digest !== digest) return { status: "corrupt" };
  if (record.body.length !== head.size || sha256(record.body) !== digest) return { status: "corrupt" };
  if (head.input_tag !== replyInputTagOf(inputJobId)) return { status: "unavailable" };
  if (head.expires_at <= now) return { status: "unavailable" };
  if (record.body.length > maxContentBytes) return { status: "unavailable" };

  const bytes = slice(record.body, offset, length);
  if (bytes === null) return { status: "invalid" };
  return { status: "ok", total: record.body.length, offset, bytes };
}

// 장부 보존 목록 한 줄(장부 frontDoorReplyRetention이 내는 꼴 그대로). jobId는 그 등록의 출력이고 자리가 그 출력의 답 글 자리인지
// 지우기 전에 대조한다.
export interface ReplyRetentionRow {
  readonly ref: string;
  readonly jobId: string;
  readonly inputJobId: string;
  readonly closesAt: number;
  readonly closed: boolean;
}

// 정리기가 기한이 지났다고 본 등록의 만료 관측을 지우기 요청 전에 장부에 적는 포트(장부 closeExpiredFrontDoorReplies). 닫힘이 적힌
// 등록의 출력 job_id만 낸다. 적지 못하면 null이다(던져도 같다).
export interface ReplyClosures {
  close(jobIds: readonly string[]): readonly string[] | null;
}

export interface ReplySweepInput {
  // 장부에 등록된 답 글 전부(장부 frontDoorReplyRetention의 값을 그대로). closed인 것과, closesAt이 now 이하이고 만료 관측 포트가
  // 닫혔다고 낸 것을 지운다. 나머지는 지우지 않는다.
  readonly registered: readonly ReplyRetentionRow[];
  readonly now: number;
  // 등록되지 않은 답 글(보관 뒤 장부에 적히지 못한 고아, 최종 이름 전에 끊긴 임시 사본)은 이 시각보다 먼저 보관됐거나 머리의 기한이
  // 지났을 때 지운다.
  readonly orphanBefore: number;
  // registered를 낸 장부가 생긴 시각. 이보다 먼저 보관된 등록되지 않은 답 글은 다른 장부에 등록된 것일 수 있어 머리의 기한이 지날 때까지
  // 지우지 않고 mismatched에 남긴다. 없으면 가리지 않는다.
  readonly since?: number;
}

// deleted: 지우고 없음을 확인함. failed: 지우거나 확인하지 못함, 또는 기한이 지난 등록의 만료 관측을 장부에 적지 못함(다음 정리가 다시 본다). mismatched: 닫힌 등록의 자리가 그 출력의 답 글
// 자리가 아니거나 그 자리의 기록이 다른 종류·다른 출력·해석 불가라 지우지 않음(장부와 보관소가 어긋났다. 사람이 본다).
export type ReplySweepAnswer =
  | { readonly status: "ok"; readonly deleted: readonly string[]; readonly failed: readonly string[]; readonly mismatched: readonly string[] }
  | { readonly status: "invalid" }
  | { readonly status: "unknown" };

const REGISTERED_KEYS = ["ref", "jobId", "inputJobId", "closesAt", "closed"];

// 임시 사본의 머리. 답 글 머리로 해석되고 자리가 그 출력의 자리일 때만 낸다. 못 읽으면 "unknown", 다른 것이면 null이다.
const pendingReplyHead = (backend: ResultBackend, key: string, slot: string) =>
  pendingHead(backend, key, parseReplyHead, (head) => replySlotOf(head.output_job_id) === slot);

function pendingHead<H>(backend: ResultBackend, key: string, parse: (head: Uint8Array) => H | null, inPlace: (head: H) => boolean): H | null | "unknown" | "absent" {
  const reader = backend.readPendingRange;
  if (typeof reader !== "function") return "absent";
  return readHead((offset, length) => reader.call(backend, key, offset, length), parse, inPlace);
}

// 기록의 머리만 읽는다. 해석되지 않거나 자리가 맞지 않으면 null이다.
function readHead<H>(range: (offset: number, length: number) => unknown, parse: (head: Uint8Array) => H | null, inPlace: (head: H) => boolean): H | null | "unknown" | "absent" {
  const prefix = backendRead(() => range(0, HEAD_LENGTH_BYTES));
  if (prefix.status === "absent") return "absent";
  if (prefix.status !== "ok") return "unknown";
  const length = headLength(prefix.bytes);
  if (length === null || prefix.bytes.length !== HEAD_LENGTH_BYTES) return null;
  const headBytes = backendRead(() => range(HEAD_LENGTH_BYTES, length));
  if (headBytes.status === "absent") return "absent";
  if (headBytes.status !== "ok") return "unknown";
  const head = headBytes.bytes.length === length ? parse(headBytes.bytes) : null;
  return head !== null && inPlace(head) ? head : null;
}

// 답 글의 기한 정리(잊기·만료의 물리 삭제 요청). 지우기는 그 키와 그 키의 임시 이름(.partial)을 지우고 폴더를 내린 뒤 없음을 다시
// 확인해야 deleted다. 확인하지 못하면 failed로 남기고 다음 정리가 다시 지운다.
// - 닫힌 등록은 지우기 전에 그 자리가 등록 출력의 답 글 자리인지, 그 자리의 기록(최종 이름, 없으면 임시 사본)이 같은 출력의 답 글인지
//   대조한다. 어긋나면 지우지 않고 mismatched다: 잘못된 등록 하나가 작업자 결과를 지우지 못하게 한다. 둘 다 없으면 답에 싣지 않는다.
// - 장부에 아직 닫힘이 없는 등록(closed가 아니고 closesAt이 now 이하)은 지우기 요청 전에 closures로 만료 관측을 적고, 장부가 닫혔다고
//   낸 것만 지운다. 함정: 관측 없이 파일만 지웠다가 지우기가 실패하면, 더 이른 시각으로 다시 연 장부가 그 등록을 열린 것으로 읽고 남은
//   파일을 준다. 등록된 답 글은 이 길로만 지운다(머리의 기한으로 지우지 않는다).
// - 만료 관측은 보관소의 어떤 I/O(sync·목록·지우기)보다 먼저 적는다. 그 I/O가 실패해 unknown으로 끝나도 본 만료는 장부에 남는다.
// - 그다음 보관소를 내린다(sync). 앞선 정리가 이름을 지운 뒤 폴더를 내리지 못했으면 그 이름은 목록에 없어 다시 지울 수 없다.
//   내리지 못하면 unknown이다.
// - 등록되지 않은 답 글은 머리를 해석한 것(reply)만 지운다. 최종 이름 없이 임시 사본만 남은 답 글도 같은 조건이다. 머리를 못 읽은
//   기록은 sweepStored의 unverified가 드러낸다.
// - 작업자 결과는 건드리지 않는다.
export function sweepReplies(backend: ResultBackend, input: ReplySweepInput, closures: ReplyClosures): ReplySweepAnswer {
  if (!isPlainObject(input) || !hasOnly(input, ["registered", "now", "orphanBefore", "since"]) || !Array.isArray(input.registered) || !isCount(input.now, 0) || !isCount(input.orphanBefore, 0)) {
    return { status: "invalid" };
  }
  const since = input.since ?? 0;
  if (!isCount(since, 0)) return { status: "invalid" };
  if (!isPlainObject(closures) || typeof closures.close !== "function") return { status: "invalid" };
  const all = new Set<string>();
  // 닫힌 등록의 자리 → 그 등록의 출력 job_id.
  const closed = new Map<string, string>();
  // 기한이 지났지만 장부에 닫힘이 아직 없는 등록의 출력 job_id → 자리.
  const expiring = new Map<string, string>();
  for (const entry of input.registered as unknown[]) {
    if (!isPlainObject(entry) || !hasOnly(entry, REGISTERED_KEYS) || Object.keys(entry).length !== REGISTERED_KEYS.length) return { status: "invalid" };
    if (!matches(entry.ref, REF) || !matches(entry.jobId, UUID) || !matches(entry.inputJobId, UUID) || !isCount(entry.closesAt, 0) || typeof entry.closed !== "boolean") {
      return { status: "invalid" };
    }
    all.add(entry.ref);
    if (entry.closed) closed.set(entry.ref, entry.jobId);
    else if (entry.closesAt <= input.now) expiring.set(entry.jobId, entry.ref);
  }
  const failed: string[] = [];
  // 지우기 요청 전에 만료 관측을 장부에 적는다. 장부가 닫혔다고 낸 등록만 지우고, 나머지는 지우지 않고 failed로 남긴다.
  if (expiring.size > 0) {
    let confirmed: unknown;
    try {
      confirmed = closures.close([...expiring.keys()]);
    } catch {
      confirmed = null;
    }
    const closedNow = new Set(Array.isArray(confirmed) ? confirmed.filter((jobId): jobId is string => typeof jobId === "string") : []);
    for (const [jobId, ref] of expiring) {
      if (closedNow.has(jobId) && !closed.has(ref)) closed.set(ref, jobId);
      else failed.push(ref);
    }
  }
  if (!syncBackend(backend)) return { status: "unknown" };
  const listed = listStored(backend);
  if (listed.status !== "ok") return { status: "unknown" };
  const deleted: string[] = [];
  const mismatched: string[] = [];
  const slotOfRef = (ref: string) => (REF.exec(ref) as RegExpExecArray)[1] as string;
  const drop = (ref: string, quietWhenAbsent: boolean) => {
    const removed = removeSlot(backend, slotOfRef(ref));
    if (removed.status === "deleted" || (removed.status === "absent" && !quietWhenAbsent)) deleted.push(ref);
    else if (removed.status !== "absent") failed.push(ref);
  };
  const unregistered = (ref: string, storedAt: number, expiresAt: number) => {
    if (expiresAt <= input.now) drop(ref, false);
    else if (storedAt < since) mismatched.push(ref);
    else if (storedAt < input.orphanBefore) drop(ref, false);
  };
  const seen = new Set<string>();
  for (const entry of listed.entries) {
    seen.add(entry.ref);
    const registeredJob = closed.get(entry.ref);
    if (registeredJob !== undefined) {
      if (slotOfRef(entry.ref) !== replySlotOf(registeredJob)) mismatched.push(entry.ref);
      else if (entry.state === "reply" && entry.outputJobId === registeredJob) drop(entry.ref, false);
      else if (entry.state === "unknown") failed.push(entry.ref);
      else mismatched.push(entry.ref);
      continue;
    }
    if (!all.has(entry.ref) && entry.state === "reply") unregistered(entry.ref, entry.storedAt, entry.expiresAt);
  }
  // 최종 이름이 없는 닫힌 등록: 그 자리의 임시 사본만 남았을 수 있다.
  for (const [ref, registeredJob] of closed) {
    if (seen.has(ref)) continue;
    const slot = slotOfRef(ref);
    if (slot !== replySlotOf(registeredJob)) {
      mismatched.push(ref);
      continue;
    }
    const head = pendingReplyHead(backend, keyOf(slot), slot);
    if (head === "unknown") failed.push(ref);
    else if (head === "absent" || (head !== null && head.output_job_id === registeredJob)) drop(ref, true);
    else mismatched.push(ref);
  }
  // 등록 없이 임시 사본만 남은 답 글(최종 이름을 붙이기 전에 끊긴 넣기). 다시 해도 새 출력 job_id라 같은 자리에 다시 오지 않는다.
  const pending = typeof backend.pendingKeys === "function" ? backendKeys(() => (backend.pendingKeys as NonNullable<ResultBackend["pendingKeys"]>).call(backend, KEY_PREFIX)) : [];
  if (pending === null) return { status: "unknown" };
  for (const key of pending) {
    const match = KEY.exec(key);
    if (match === null) continue;
    const slot = match[1] as string;
    const ref = refOf(slot);
    if (seen.has(ref) || all.has(ref)) continue;
    const head = pendingReplyHead(backend, key, slot);
    if (head === "unknown") failed.push(ref);
    else if (head !== null && head !== "absent") unregistered(ref, head.stored_at, head.expires_at);
  }
  return { status: "ok", deleted, failed, mismatched };
}

// 앞선 이름 바꿈을 디스크에 내린다. 내릴 것이 없는 백엔드는 참이다.
function syncBackend(backend: ResultBackend): boolean {
  if (typeof backend.sync !== "function") return true;
  try {
    const synced: unknown = backend.sync();
    return isPlainObject(synced) && synced.status === "ok";
  } catch {
    return false;
  }
}

function backendKeys(call: () => unknown): readonly string[] | null {
  try {
    const answer = call();
    if (!isPlainObject(answer) || answer.status !== "ok" || !Array.isArray(answer.keys)) return null;
    return (answer.keys as unknown[]).filter((key): key is string => typeof key === "string");
  } catch {
    return null;
  }
}

// ---- 작업 질문 ----
//
// 본체가 start_worker로 넘긴 질문 글을 같은 백엔드·같은 키 꼴에 닫힌 v3 머리로 둔다. 장부의 부탁 줄에는 여기서 낸 참조(source_ref)와
// 질문 바이트의 digest(input_digest)만 남는다. 다른 종류의 읽기는 v3 머리를 해석하지 않아 없는 것과 같다.
// - 자리는 소유자·재시도 키·질문의 digest에서 유도한다. 같은 부탁을 다시 하면 같은 자리라 파일이 늘지 않고, 같은 키의 다른 질문은 다른
//   자리라 앞 질문을 덮을 수 없다. 자리를 키로만 정하면 장부에 적히지 못한 질문 하나가 기한까지 그 키의 다음 질문을 모두 막는다.
// - 소유자와 재시도 키는 표식(SHA-256)으로만 둔다.
// - 기한은 처음 넣을 때 머리에 적고 바뀌지 않는다. 질문은 소유자 입력의 원문에서 나온 사본이라, 부르는 쪽은 그 원문의 만료를 넘긴다.

// 질문 바이트의 상한(기록 머리 제외). 작업자 결과와 같은 값이라 같은 기록 상한(maxRecordBytes)에 든다.
export const BRIEF_MAX_BYTES = 16_384;

interface BriefHead {
  readonly v: 3;
  readonly kind: "worker_brief";
  readonly owner_tag: string;
  readonly request_tag: string;
  readonly digest: string;
  readonly size: number;
  readonly stored_at: number;
  readonly expires_at: number;
}
const BRIEF_HEAD_KEYS = ["digest", "expires_at", "kind", "owner_tag", "request_tag", "size", "stored_at", "v"];
// 재시도 키의 꼴. 공백과 제어 문자가 없어야 아래 표식의 구분자(NUL)와 섞이지 않는다.
const RETRY_KEY = /^[\x21-\x7e]{1,200}$/;

const briefOwnerTagOf = (owner: string) => sha256Text(`olive/result-store/v3/worker-brief-owner\u0000${owner}`);
const briefRequestTagOf = (owner: string, retryKey: string) => sha256Text(`olive/result-store/v3/worker-brief-request\u0000${owner}\u0000${retryKey}`);
const briefSlotOf = (requestTag: string, digest: string) => slotFrom(`olive/result-store/v3/worker-brief-slot\u0000${requestTag}\u0000${digest}`);

function parseBriefHead(bytes: Uint8Array): BriefHead | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!isPlainObject(value) || Object.keys(value).length !== BRIEF_HEAD_KEYS.length || !hasOnly(value, BRIEF_HEAD_KEYS)) return null;
  if (value.v !== 3 || value.kind !== "worker_brief" || !matches(value.owner_tag, SHA256) || !matches(value.request_tag, SHA256) || !matches(value.digest, SHA256)) return null;
  if (!isCount(value.size, 1) || value.size > BRIEF_MAX_BYTES || !isCount(value.stored_at, 0) || !isCount(value.expires_at, 1) || value.expires_at <= value.stored_at) return null;
  return value as unknown as BriefHead;
}

const splitBrief = (bytes: Uint8Array) => splitWith(bytes, parseBriefHead);
const intactBrief = (record: { readonly head: BriefHead; readonly body: Uint8Array }) => record.body.length === record.head.size && sha256(record.body) === record.head.digest;

export interface BriefPlaceInput {
  // 질문을 낸 논리 요청과 그 부탁의 재시도 키.
  readonly owner: string;
  readonly retryKey: string;
  readonly body: Uint8Array;
}

// 이 질문이 놓일 참조와 digest. 백엔드를 부르지 않는다: 장부의 같은 키의 부탁과 먼저 대조하고, 다른 질문이면 저장하지 않게 하려는 것이다.
export function briefPlace(input: BriefPlaceInput): { readonly ref: string; readonly digest: string } | null {
  if (!isPlainObject(input) || !hasOnly(input, ["owner", "retryKey", "body"])) return null;
  const { owner, retryKey, body } = input;
  if (!matches(owner, UUID) || !matches(retryKey, RETRY_KEY) || !(body instanceof Uint8Array) || body.length === 0) return null;
  const digest = sha256(body);
  return { ref: refOf(briefSlotOf(briefRequestTagOf(owner, retryKey), digest)), digest };
}

export interface BriefStoreInput extends BriefPlaceInput {
  readonly now: number;
  // 새로 넣을 때의 기한. 이미 있는 질문의 기한은 바꾸지 않는다.
  readonly expiresAt: number;
}

export type BriefStoreAnswer =
  // created: false는 같은 부탁의 같은 질문이 이미 있던 것이다. expiresAt은 머리에 적힌 기한이다.
  | { readonly status: "stored"; readonly ref: string; readonly digest: string; readonly expiresAt: number; readonly created: boolean }
  // 그 자리에 다른 종류의 기록이 있다. 덮지 않는다.
  | { readonly status: "conflict" }
  // expired: 이미 있던 같은 질문의 기한이 지났다. 되살리지 않는다.
  | { readonly status: "rejected"; readonly reason: "invalid_input" | "too_large" | "expired" }
  | { readonly status: "unknown" };

// 질문을 보관하고 참조와 digest를 낸다. 넣은 뒤(또는 이미 있던 것을) 다시 읽어 온전할 때만 낸다. 부르는 쪽은 stored를 받은 뒤에만 장부에 적는다.
export function storeBrief(backend: ResultBackend, input: BriefStoreInput): BriefStoreAnswer {
  if (!isPlainObject(input) || !hasOnly(input, ["owner", "retryKey", "body", "now", "expiresAt"])) return { status: "rejected", reason: "invalid_input" };
  const { owner, retryKey, body: given, now, expiresAt } = input;
  if (!isCount(now, 0) || !isCount(expiresAt, 1) || expiresAt <= now || !(given instanceof Uint8Array)) return { status: "rejected", reason: "invalid_input" };
  if (given.length > BRIEF_MAX_BYTES) return { status: "rejected", reason: "too_large" };
  // digest를 계산한 바이트와 넣는 바이트가 같은 사본이다.
  const body = new Uint8Array(given);
  const place = briefPlace({ owner, retryKey, body });
  if (place === null) return { status: "rejected", reason: "invalid_input" };
  const { ref, digest } = place;

  const key = keyOf((REF.exec(ref) as RegExpExecArray)[1] as string);
  const head: BriefHead = {
    v: 3,
    kind: "worker_brief",
    owner_tag: briefOwnerTagOf(owner),
    request_tag: briefRequestTagOf(owner, retryKey),
    digest,
    size: body.length,
    stored_at: now,
    expires_at: expiresAt,
  };
  const put = backendStatus(() => backend.putNew(key, encodeRecord(head, body)), ["stored", "exists"] as const);
  if (put === "unknown") return { status: "unknown" };

  const check = backendRead(() => backend.read(key));
  const record = check.status === "ok" ? splitBrief(check.bytes) : null;
  const same = record !== null && record.head.owner_tag === head.owner_tag && record.head.request_tag === head.request_tag && record.head.digest === digest && intactBrief(record);
  if (put === "stored") {
    if (same && record.head.stored_at === now && record.head.expires_at === expiresAt) return { status: "stored", ref, digest, expiresAt, created: true };
    backendStatus(() => backend.remove(key), ["removed", "absent"] as const);
    return { status: "unknown" };
  }
  // 이미 있는 자리는 지우지 않는다: 앞선 보관이 낸 참조가 장부에 적혔을 수 있다.
  if (check.status !== "ok") return { status: "unknown" };
  if (record === null) return splitRecord(check.bytes) !== null || splitReply(check.bytes) !== null ? { status: "conflict" } : { status: "unknown" };
  if (!same) return { status: "unknown" };
  if (record.head.expires_at <= now) return { status: "rejected", reason: "expired" };
  return { status: "stored", ref, digest, expiresAt: record.head.expires_at, created: false };
}

export interface BriefReadInput {
  // 장부의 부탁 줄이 적은 셋(owner, source_ref, input_digest).
  readonly ref: string;
  readonly owner: string;
  readonly digest: string;
  readonly now: number;
}

export type BriefReadAnswer =
  | { readonly status: "ok"; readonly digest: string; readonly expiresAt: number; readonly bytes: Uint8Array }
  // 기한이 지났다(정각부터). 파일이 아직 있어도 바이트를 내주지 않는다.
  | { readonly status: "expired" }
  // 없음, 지운 것, 남의 것, 질문이 아닌 기록.
  | { readonly status: "absent" }
  // 소유자의 질문 자리인데 바이트나 digest가 부탁한 것과 다르다.
  | { readonly status: "corrupt" }
  | { readonly status: "invalid" }
  | { readonly status: "unknown" };

// 저장한 질문을 읽는다. ok의 바이트는 SHA-256이 digest와 같음을 확인한 새 사본이다. 기한은 머리에 적힌 것만 본다: 저장한 뒤 입력을 잊었거나
// 취소했는지는 장부만 알므로, 질문을 쓰는 쪽은 장부까지 보는 runtime/tools-adapter.ts의 briefReader로 읽는다.
export function readBrief(backend: ResultBackend, input: BriefReadInput): BriefReadAnswer {
  if (!isPlainObject(input) || !hasOnly(input, ["ref", "owner", "digest", "now"])) return { status: "invalid" };
  const { ref, owner, digest, now } = input;
  const match = matches(ref, REF) ? REF.exec(ref) : null;
  if (match === null || !matches(owner, UUID) || !matches(digest, SHA256) || !isCount(now, 0)) return { status: "invalid" };
  const slot = match[1] as string;
  const got = backendRead(() => backend.read(keyOf(slot)));
  if (got.status !== "ok") return got;
  const record = splitBrief(got.bytes);
  if (record === null || record.head.owner_tag !== briefOwnerTagOf(owner)) return { status: "absent" };
  if (briefSlotOf(record.head.request_tag, record.head.digest) !== slot || record.head.digest !== digest) return { status: "corrupt" };
  if (record.head.expires_at <= now) return { status: "expired" };
  if (!intactBrief(record)) return { status: "corrupt" };
  return { status: "ok", digest, expiresAt: record.head.expires_at, bytes: new Uint8Array(record.body) };
}

// 원문을 더 쓸 수 없는 입력의 논리 요청 ID(장부 peekEndedInputs). 질문과 작업자 결과의 소유자와 같은 ID다. 질문의 정리에는 세션 전체로 본
// 목록을, 결과의 정리에는 입력 하나로 본 목록을 넘긴다.
export interface BriefEndings {
  ended(now: number): Answer<readonly string[]>;
}

// deleted: 지우고 없음을 확인함. failed: 지우려 했으나 확인하지 못함(다음 정리가 다시 본다). unverified: 질문인지, 기한이 언제인지 확인하지
// 못해 남긴 기록(머리를 못 읽음·손상, 머리 전에 끊긴 임시 사본). 다른 종류의 손상된 기록도 들어간다. 읽기 장애가 아니면 다음 정리로도 사라지지 않으니 사람이 본다.
// endings가 unknown이면 끝난 입력을 몰라 머리의 기한으로만 지웠다. 잊은 입력의 질문이 남아 있을 수 있다.
export type BriefSweepAnswer =
  | { readonly status: "ok"; readonly deleted: readonly string[]; readonly failed: readonly string[]; readonly unverified: readonly string[]; readonly endings: "applied" | "unknown" }
  | { readonly status: "invalid" }
  | { readonly status: "unknown" };

// 머리의 기한이 지났거나 끝난 입력의 것인 질문을 지운다. 장부에 적히지 못한 고아도 같다.
// 끝난 입력을 모르는 것이 기한에 따른 삭제를 막지 않는다: 막으면 장부가 고장 난 동안 기한 지난 원문이 끝없이 남는다.
// 최종 이름 없이 임시 사본만 남은 질문도 본다: 같은 질문을 다시 부탁하지 않으면 그 사본을 치우는 넣기가 오지 않는다.
export function sweepBriefs(backend: ResultBackend, input: { readonly now: number }, endings: BriefEndings): BriefSweepAnswer {
  if (!isPlainObject(input) || !hasOnly(input, ["now"]) || !isCount(input.now, 0)) return { status: "invalid" };
  const now = input.now;
  const ended = askEnded(endings, now, briefOwnerTagOf);
  const swept = sweepHeads(backend, "brief", (head) => head.v === 3 && (head.expires_at <= now || ended?.has(head.owner_tag) === true));
  return swept === null ? { status: "unknown" } : { status: "ok", ...swept, endings: ended === null ? "unknown" : "applied" };
}

export type ResultSweepAnswer =
  // 세 목록의 뜻은 BriefSweepAnswer와 같다. unverified에는 다른 종류의 손상된 기록도 들어간다.
  | { readonly status: "ok"; readonly deleted: readonly string[]; readonly failed: readonly string[]; readonly unverified: readonly string[] }
  | { readonly status: "invalid" }
  // ledger: 끝난 입력을 몰라 아무것도 지우지 않았다. store: 보관소를 내리거나 목록을 읽지 못해 아무것도 지우지 않았다.
  | { readonly status: "unknown"; readonly cause: "ledger" | "store" };

// 끝난 입력의 작업자 결과를 지운다(임시 사본 포함). 장부에 적혀 고아 정리(sweepStored)의 keep에 든 결과도, 적히지 못한 결과도 같다.
// 결과의 머리에는 기한이 없어 끝난 입력을 모르면 지울 것을 고를 수 없다.
// 입력이 끝난 뒤에 온 보고나 재전송은 다시 보관된다. 그 파일은 다음 정리가 지운다.
export function sweepResults(backend: ResultBackend, input: { readonly now: number }, endings: BriefEndings): ResultSweepAnswer {
  if (!isPlainObject(input) || !hasOnly(input, ["now"]) || !isCount(input.now, 0)) return { status: "invalid" };
  const ended = askEnded(endings, input.now, ownerTagOf);
  if (ended === null) return { status: "unknown", cause: "ledger" };
  const swept = sweepHeads(backend, "stored", (head) => (head.v === 1 || head.v === 4) && ended.has(head.owner));
  return swept === null ? { status: "unknown", cause: "store" } : { status: "ok", ...swept };
}

// 목록에서 그 상태인 기록과 임시 사본만 남은 기록의 머리를 읽어, due가 고른 것을 지운다. 보관소를 내리거나 목록을 읽지 못하면 null이고
// 아무것도 지우지 않는다.
function sweepHeads(backend: ResultBackend, kind: "stored" | "brief", due: (head: AnyHead) => boolean): { deleted: string[]; failed: string[]; unverified: string[] } | null {
  if (!syncBackend(backend)) return null;
  const listed = listStored(backend);
  if (listed.status !== "ok") return null;
  const pending = typeof backend.pendingKeys === "function" ? backendKeys(() => (backend.pendingKeys as NonNullable<ResultBackend["pendingKeys"]>).call(backend, KEY_PREFIX)) : [];
  if (pending === null) return null;

  const deleted: string[] = [];
  const failed: string[] = [];
  const unverified: string[] = [];
  const settle = (slot: string, head: AnyHead | null | "unknown" | "absent") => {
    const ref = refOf(slot);
    if (head === "absent") return;
    if (head === "unknown" || head === null) {
      unverified.push(ref);
      return;
    }
    if (!due(head)) return;
    const removed = removeSlot(backend, slot);
    if (removed.status === "deleted" || removed.status === "absent") deleted.push(ref);
    else failed.push(ref);
  };
  const seen = new Set<string>();
  for (const { ref, state } of listed.entries) {
    seen.add(ref);
    const slot = (REF.exec(ref) as RegExpExecArray)[1] as string;
    if (state === "damaged" || state === "unknown") unverified.push(ref);
    else if (state === kind) settle(slot, readHead((offset, length) => backend.readRange(keyOf(slot), offset, length), parseAnyHead, (head) => slotOfHead(head) === slot));
  }
  for (const key of pending) {
    const slot = KEY.exec(key)?.[1];
    if (slot !== undefined && !seen.has(refOf(slot))) settle(slot, pendingHead(backend, key, parseAnyHead, (head) => slotOfHead(head) === slot));
  }
  return { deleted, failed, unverified };
}

type AnyHead = Head | ReplyHead | BriefHead;
const parseAnyHead = (bytes: Uint8Array): AnyHead | null => parseHead(bytes) ?? parseReplyHead(bytes) ?? parseBriefHead(bytes);
const slotOfHead = (head: AnyHead) =>
  head.v === 1 || head.v === 4 ? slotOf(head.run) : head.v === 2 ? replySlotOf(head.output_job_id) : briefSlotOf(head.request_tag, head.digest);

// 끝난 입력의 소유자 표식. 모르면 null이다.
function askEnded(endings: BriefEndings, now: number, tagOf: (owner: string) => string): ReadonlySet<string> | null {
  try {
    const answer: unknown = endings.ended(now);
    if (!isPlainObject(answer) || answer.known !== true || !Array.isArray(answer.value)) return null;
    return answer.value.every((owner) => matches(owner, UUID)) ? new Set((answer.value as string[]).map(tagOf)) : null;
  } catch {
    return null;
  }
}
