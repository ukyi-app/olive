// 제어(실행기) ↔ 대리(역할 컨테이너의 PID 1) 사이 링크의 메시지와 그 바이트. 양쪽이 이 파일 하나를 import한다.
// 틀은 transport/framing.ts 그대로다: 메시지는 봉투 틀(길이 접두 + UTF-8 JSON), 자격 값은 start 바로 뒤의 자격 값 틀(0x01) 하나, 역할
// 프로그램의 stdin에 넣을 바이트는 그 뒤의 값 틀(0x02) 하나(start에 stdin_digest가 있을 때만), 역할이 읽을 변경 묶음은 그 뒤의 결과 조각
// 틀(0x03) 여럿(start에 input_file이 있을 때만), 역할이 남긴 결과 묶음은 exited 바로 앞의 결과 조각 틀 여럿(start에 artifact가 있을 때만).
// 메시지 표와 차례는 agent.md.
//
// 함정: 링크의 말에는 서명이 없다. 누가 보냈는지는 배치(제어만 듣는 소켓, 역할에 읽기 전용인 폴더)가 정하고, 이 파일은 꼴과 차례만 본다.
// 그래서 꼴·차례가 하나라도 어긋나면 디코더는 거절하고 끝난다(다시 동기화하지 않는다). 받는 쪽은 그것을 링크 이상으로 다룬다.
//
// 자격 값은 JSON을 지나지 않는다. 시작(start) 바로 뒤의 값 틀로만 오고, 디코딩한 값은 CredentialValue에 싸여
// JSON.stringify·console.log·오류 메시지에 바이트가 실리지 않는다. 거절 사유는 언제나 이름뿐이다.
// 가림의 보장은 CredentialValue와 LinkError까지다. 계약을 어긴 제어가 같은 바이트를 start의 다른 칸(argv·env 등)에 넣으면
// 디코딩한 start 전체에는 그 바이트가 있다(program·cwd·argv·다른 환경 값에 있으면 대리는 띄우지 않지만, 실행 ID 같은 다른 칸은 대조하지 않는다). 그래서 받은 start 전체를 직렬화·inspect·로그에
// 넘기지 않는다. 칸 전부와 대조하지 않는 까닭: 실행 ID·지문·수 칸은 짧은 값과 우연히 겹칠 수 있어 "전체에 없음"을 약속할 수 없다.
import { createHash, timingSafeEqual } from "node:crypto";
import { ARTIFACT_MAX_BYTES, ArtifactAssembler, type ArtifactClaim, ExpectedArtifact } from "../transport/artifact.ts";
import {
  type ArtifactDecodeStep,
  type ArtifactFrameDecoder,
  type ArtifactFrameRejectReason,
  type ArtifactPiece,
  createArtifactFrameDecoder,
  createFrameDecoder,
  createWorkerFrameDecoder,
  encodeFrame,
  type DecodeStep,
  type SessionFrameRejectReason,
  type WorkerDecodeStep,
} from "../transport/framing.ts";

// 메시지의 칸이나 차례가 바뀌면 올린다. 판이 다른 둘은 첫 메시지에서 서로 거절한다: 대리는 계약 밖 코드로 끝나고 제어는 link_rejected로 잠근다.
export const LINK_VERSION = 2;

// 역할 프로그램의 stdout을 실을 때 한 메시지의 원 바이트 상한. base64로 4/3배가 되어도 봉투 상한(64KiB) 안에 든다.
export const OUTPUT_CHUNK_BYTES = 32 * 1024;
// start가 고를 수 있는 stdout 상한의 최대. 실행기 기본값(64KiB)의 네 배까지만 받는다.
export const OUTPUT_MAX_BYTES = 256 * 1024;
const ARGV_MAX = 256;
const ENV_MAX = 128;

export type RunId = string;

// 제어 → 대리
export type ControlMessage =
  | {
      readonly type: "start";
      readonly run_id: RunId;
      readonly program: string;
      readonly argv: readonly string[];
      readonly cwd: string;
      // 자격 밖의 고정 환경. 자격 값은 credential_env 이름으로 대리가 넣는다.
      readonly env: Readonly<Record<string, string>>;
      readonly credential_env: string;
      // 뒤따르는 값 틀의 SHA-256(소문자 16진 64자). 디코더가 값과 대조한다.
      readonly credential_digest: string;
      // 자격 값 틀 뒤에 오는 stdin 값 틀의 SHA-256. 칸이 없으면 그 틀도 없고 대리는 stdin을 열지 않는다.
      readonly stdin_digest?: string;
      // 있으면 프로그램이 끝난 뒤 결과 묶음의 파일을 읽어 올린다. 칸이 없는 start의 바이트와 그 답은 이 칸이 없던 때와 같다.
      // 이 칸을 모르는 대리는 start를 거절하고 끝나므로, 프로그램이 돌고 나서 묶음만 사라지는 일이 없다.
      readonly artifact?: true;
      // 있으면 앞의 값 틀들 뒤에 이 지문·길이의 묶음이 조각으로 오고, 대리가 그것을 정한 파일로 쓴 뒤에만 띄운다. 이 칸을 모르는 대리는
      // start를 거절하고 끝나므로 역할이 묶음 없이 뜨지 않는다.
      readonly input_file?: ArtifactClaim;
      readonly output_bytes: number;
      // 에포크 밀리초.
      readonly deadline_at: number;
      readonly lease_until: number;
    }
  | { readonly type: "renew"; readonly run_id: RunId; readonly lease_until: number }
  | { readonly type: "terminate"; readonly seq: number }
  | { readonly type: "count"; readonly seq: number }
  // 작업 공간(역할 컨테이너의 /tmp 전체)을 비우고 센다(D-154). 열린 실행 밖의 요청이다.
  | { readonly type: "clean"; readonly seq: number };

// 대리 → 제어
export type NotSpawnedReason = "aborted" | "cleanup_busy" | "spawn_failed" | "refused" | "expired" | "space_not_clean";
// 묶음을 올리지 않은 까닭. 파일이 없는 것("none")은 까닭이 아니다: 역할이 묶음 없이 끝난 정상 경우다.
export const BUNDLE_REFUSALS = [
  // 읽기 전에 정한 것: 0으로 끝나지 않았거나 출력이 넘쳤다, 남은 프로세스가 있거나 모른다, 취소·기한·임대가 지났다.
  "not_finished", "leftover", "stopped",
  // 여는 데서: 폴더가 링크이거나 열리지 않는다, 파일이 링크다, 그 밖의 오류(읽는 중 포함)다.
  "bad_folder", "link", "unreadable",
  // 연 파일이: 일반 파일이 아니다, 역할의 uid가 아니다, 이름이 둘 이상이다, 0바이트다, 상한을 넘는다, 잰 뒤에 길이가 바뀌었다.
  "not_file", "not_own", "hard_link", "empty", "too_large", "changed",
] as const;
export type BundleRefusal = (typeof BUNDLE_REFUSALS)[number];
export type BundleState = "none" | "sent" | BundleRefusal;
export type AgentMessage =
  | { readonly type: "hello" }
  | { readonly type: "spawned"; readonly run_id: RunId }
  | { readonly type: "output"; readonly run_id: RunId; readonly data: string }
  | {
      readonly type: "exited";
      readonly run_id: RunId;
      readonly code: number | null;
      readonly signal: string | null;
      readonly overflow: boolean;
      // 앞서 보낸 output 조각의 원 바이트 합.
      readonly stdout_bytes: number;
      // start에 artifact가 있을 때만, 그때는 반드시 있다. "sent"면 묶음의 조각이 모두 이 말보다 먼저 갔다.
      readonly artifact?: BundleState;
    }
  | { readonly type: "not_spawned"; readonly run_id: RunId; readonly reason: NotSpawnedReason }
  | { readonly type: "unconfirmed"; readonly run_id: RunId }
  | { readonly type: "terminated"; readonly seq: number }
  // 정리 코어의 survivors() 그대로. 0은 확인, null은 모름.
  | { readonly type: "counted"; readonly seq: number; readonly survivors: number | null }
  // 비운 뒤 작업 공간 루트 바로 아래 남은 항목 수. 0은 확인, null은 모름·거절(열린 실행, 남은 프로세스, 파일 오류).
  | { readonly type: "cleaned"; readonly seq: number; readonly left: number | null };

const BUNDLE_STATES: readonly unknown[] = ["none", "sent", ...BUNDLE_REFUSALS];
const NOT_SPAWNED: readonly NotSpawnedReason[] = ["aborted", "cleanup_busy", "spawn_failed", "refused", "expired", "space_not_clean"];

export type LinkErrorCode =
  | SessionFrameRejectReason
  | ArtifactFrameRejectReason
  // 이름을 모르는 메시지, 또는 판(v)이 다르다.
  | "link_unknown_message"
  // 칸이 빠지거나 더 있거나 꼴이 틀리다.
  | "link_bad_message"
  // 차례가 틀리다(값 틀이 start 바로 뒤가 아님, hello가 처음이 아님 등).
  | "link_out_of_order"
  // 값 틀이 start의 실행 ID·지문과 맞지 않거나 값이 지문과 다르다.
  | "link_credential_mismatch"
  // stdin 값 틀이 start의 실행 ID·stdin_digest와 맞지 않거나 값이 그 지문과 다르다.
  | "link_stdin_mismatch"
  // 내려받는 묶음의 조각이 start의 실행 ID·지문·길이와 맞지 않거나, 이어지지 않거나, 다 온 바이트가 그 지문과 다르다.
  | "link_input_file_mismatch"
  // stdout 조각의 합이 상한을 넘거나 exited가 말하는 합과 다르다.
  | "link_output_mismatch"
  // 결과 묶음의 조각이 이어지지 않거나 지문이 다르거나, exited가 말하는 묶음과 다르다.
  | "link_artifact_mismatch";

// 진단에 쓰는 것은 code뿐이다. 받은 바이트·값은 담지 않는다.
export class LinkError extends Error {
  constructor(readonly code: LinkErrorCode) {
    super(code);
  }
}

// 디코딩한 값 틀의 바이트. 비공개 칸에만 있고 열거·직렬화·inspect에 나오지 않는다.
// take()는 한 번만 바이트를 내준다. 받은 쪽이 쓰고 나서 0으로 채운다. 쓰지 않을 값은 discard()로 0으로 채운다.
class HiddenBytes {
  #bytes: Uint8Array | null;
  readonly #label: string;
  constructor(bytes: Uint8Array, label: string) {
    this.#bytes = bytes;
    this.#label = label;
  }
  take(): Uint8Array | null {
    const bytes = this.#bytes;
    this.#bytes = null;
    return bytes;
  }
  discard(): void {
    this.#bytes?.fill(0);
    this.#bytes = null;
  }
  toJSON(): string {
    return this.#label;
  }
  toString(): string {
    return this.#label;
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.#label;
  }
}
export class CredentialValue extends HiddenBytes {
  constructor(bytes: Uint8Array) {
    super(bytes, "[credential]");
  }
}
export class StdinValue extends HiddenBytes {
  constructor(bytes: Uint8Array) {
    super(bytes, "[stdin]");
  }
}

export class InputFileValue extends HiddenBytes {
  constructor(bytes: Uint8Array) {
    super(bytes, "[input_file]");
  }
}

export type StartMessage = Extract<ControlMessage, { type: "start" }>;
// 대리 쪽 디코더가 내는 것. start는 뒤따르는 틀이 모두 오고 짝이 맞은 뒤에만 나온다. stdin은 stdin_digest가, inputFile은 input_file이 있을 때만 있다.
export type ReceivedStart = StartMessage & { readonly credential: CredentialValue; readonly stdin?: StdinValue; readonly inputFile?: InputFileValue };
// 제어 쪽 디코더가 내는 것. 묶음은 지문까지 맞춘 뒤 그 실행의 exited에 실어 낸다.
export type ReceivedAgent = Exclude<AgentMessage, { type: "exited" }> | (Extract<AgentMessage, { type: "exited" }> & { readonly bundle?: Uint8Array });
export type ReceivedControl = Exclude<ControlMessage, StartMessage> | ReceivedStart;

export function discardStart(start: ReceivedStart): void {
  start.credential.discard();
  start.stdin?.discard();
  start.inputFile?.discard();
}

// ---- 인코딩 ----

const utf8 = new TextEncoder();

function envelope(message: object): Uint8Array {
  const encoded = encodeFrame(utf8.encode(JSON.stringify({ v: LINK_VERSION, ...message })));
  if (!encoded.ok) throw new LinkError("link_bad_message");
  return encoded.frame;
}

// 제어가 보낼 봉투 틀. 보내기 전에 받는 쪽과 같은 꼴 검사를 지난다.
// start 바로 뒤에는 같은 실행 ID·지문의 값 틀(framing.ts의 encodeCredentialFrame)을 이어 보낸다. 이 파일은 값 틀을 만들지 않는다:
// src/에서 값 틀을 만드는 자리는 감독의 credential-send.ts와 제어의 src/executor/remote-agent.ts 둘로 묶여 있다
// (test/supervisor/dispatch/credential-send.test.ts).
export function encodeControl(message: ControlMessage): Uint8Array {
  refuseUnless(checkControl({ v: LINK_VERSION, ...message }));
  return envelope(message);
}

export function encodeAgent(message: AgentMessage): Uint8Array {
  refuseUnless(checkAgent({ v: LINK_VERSION, ...message }));
  return envelope(message);
}

// 타입 밖의 객체가 런타임에 들어와도 받는 쪽 디코더와 같은 사유로 거절한다.
function refuseUnless(checked: object | "unknown" | null): void {
  if (checked === "unknown") throw new LinkError("link_unknown_message");
  if (checked === null) throw new LinkError("link_bad_message");
}

// stdout 바이트를 output 메시지들로 자른다. 해석하지 않는다.
export function outputMessages(runId: RunId, stdout: Uint8Array): AgentMessage[] {
  const messages: AgentMessage[] = [];
  for (let at = 0; at < stdout.length; at += OUTPUT_CHUNK_BYTES) {
    messages.push({ type: "output", run_id: runId, data: Buffer.from(stdout.subarray(at, at + OUTPUT_CHUNK_BYTES)).toString("base64") });
  }
  return messages;
}

export function digestMatches(value: Uint8Array, digest: string): boolean {
  if (!DIGEST.test(digest)) return false;
  return timingSafeEqual(createHash("sha256").update(value).digest(), Buffer.from(digest, "hex"));
}

// ---- 꼴 검사 ----

// 계약 v1 스키마(src/contract/v1/schema.ts)의 UUID·SHA256과 같은 꼴이다. src/는 계약을 index.ts로만 import하고 그 공개 면이
// 이 정규식을 내지 않아 여기 다시 둔다. 둘이 갈리면 test/agent/link.test.ts의 대조 사례가 걸린다.
export const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const DIGEST = /^[0-9a-f]{64}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const keysAre = (value: Fields, keys: readonly string[]) => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};
const text = (value: unknown): value is string => typeof value === "string" && !value.includes("\0");
const absolute = (value: unknown) => text(value) && value.startsWith("/");
const epochMs = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const runId = (value: unknown) => typeof value === "string" && RUN_ID.test(value);

function envOk(value: unknown, credentialEnv: string): boolean {
  if (!isObject(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= ENV_MAX && entries.every(([name, v]) => ENV_NAME.test(name) && name !== credentialEnv && text(v));
}

function claimOk(value: unknown): boolean {
  if (!isObject(value) || !keysAre(value, ["digest", "length"])) return false;
  return typeof value.digest === "string" && DIGEST.test(value.digest) && positive(value.length) && value.length <= ARTIFACT_MAX_BYTES;
}

// 꼴이 맞으면 v를 뺀 메시지, 아니면 null. 이름을 모르면 "unknown".
function checkControl(raw: unknown): ControlMessage | "unknown" | null {
  if (!isObject(raw) || raw.v !== LINK_VERSION) return "unknown";
  const m = raw;
  switch (m.type) {
    case "start":
      if (!keysAre(m, ["v", "type", "run_id", "program", "argv", "cwd", "env", "credential_env", "credential_digest", "output_bytes", "deadline_at", "lease_until", ...["stdin_digest", "artifact", "input_file"].filter((key) => Object.hasOwn(m, key))])) return null;
      if (!runId(m.run_id) || !absolute(m.program) || !absolute(m.cwd)) return null;
      if (!Array.isArray(m.argv) || m.argv.length > ARGV_MAX || !m.argv.every(text)) return null;
      if (typeof m.credential_env !== "string" || !ENV_NAME.test(m.credential_env) || !envOk(m.env, m.credential_env)) return null;
      if (typeof m.credential_digest !== "string" || !DIGEST.test(m.credential_digest)) return null;
      if (Object.hasOwn(m, "stdin_digest") && (typeof m.stdin_digest !== "string" || !DIGEST.test(m.stdin_digest))) return null;
      if (Object.hasOwn(m, "artifact") && m.artifact !== true) return null;
      if (Object.hasOwn(m, "input_file") && !claimOk(m.input_file)) return null;
      if (!positive(m.output_bytes) || m.output_bytes > OUTPUT_MAX_BYTES || !epochMs(m.deadline_at) || !epochMs(m.lease_until)) return null;
      return strip(m) as ControlMessage;
    case "renew":
      return keysAre(m, ["v", "type", "run_id", "lease_until"]) && runId(m.run_id) && epochMs(m.lease_until) ? (strip(m) as ControlMessage) : null;
    case "terminate":
    case "count":
    case "clean":
      return keysAre(m, ["v", "type", "seq"]) && positive(m.seq) ? (strip(m) as ControlMessage) : null;
    default:
      return "unknown";
  }
}

function checkAgent(raw: unknown): AgentMessage | "unknown" | null {
  if (!isObject(raw) || raw.v !== LINK_VERSION) return "unknown";
  const m = raw;
  switch (m.type) {
    case "hello":
      return keysAre(m, ["v", "type"]) ? (strip(m) as AgentMessage) : null;
    case "spawned":
    case "unconfirmed":
      return keysAre(m, ["v", "type", "run_id"]) && runId(m.run_id) ? (strip(m) as AgentMessage) : null;
    case "output":
      return keysAre(m, ["v", "type", "run_id", "data"]) &&
        runId(m.run_id) &&
        typeof m.data === "string" &&
        m.data.length > 0 &&
        BASE64.test(m.data) &&
        base64Bytes(m.data) <= OUTPUT_CHUNK_BYTES
        ? (strip(m) as AgentMessage)
        : null;
    case "exited":
      return keysAre(m, ["v", "type", "run_id", "code", "signal", "overflow", "stdout_bytes", ...(Object.hasOwn(m, "artifact") ? ["artifact"] : [])]) &&
        (!Object.hasOwn(m, "artifact") || BUNDLE_STATES.includes(m.artifact)) &&
        runId(m.run_id) &&
        (m.code === null || Number.isSafeInteger(m.code)) &&
        (m.signal === null || (typeof m.signal === "string" && /^SIG[A-Z0-9]{1,12}$/.test(m.signal))) &&
        typeof m.overflow === "boolean" &&
        Number.isSafeInteger(m.stdout_bytes) &&
        (m.stdout_bytes as number) >= 0 &&
        (!m.overflow || m.stdout_bytes === 0)
        ? (strip(m) as AgentMessage)
        : null;
    case "not_spawned":
      return keysAre(m, ["v", "type", "run_id", "reason"]) && runId(m.run_id) && NOT_SPAWNED.includes(m.reason as NotSpawnedReason)
        ? (strip(m) as AgentMessage)
        : null;
    case "terminated":
      return keysAre(m, ["v", "type", "seq"]) && positive(m.seq) ? (strip(m) as AgentMessage) : null;
    case "counted":
      return keysAre(m, ["v", "type", "seq", "survivors"]) &&
        positive(m.seq) &&
        (m.survivors === null || (Number.isSafeInteger(m.survivors) && (m.survivors as number) >= 0))
        ? (strip(m) as AgentMessage)
        : null;
    case "cleaned":
      return keysAre(m, ["v", "type", "seq", "left"]) && positive(m.seq) && (m.left === null || (Number.isSafeInteger(m.left) && (m.left as number) >= 0))
        ? (strip(m) as AgentMessage)
        : null;
    default:
      return "unknown";
  }
}

// BASE64를 지난 글의 원 바이트 수. 봉투 상한만으로는 한 조각의 상한을 지키지 못한다(32KiB보다 큰 조각의 base64도 64KiB 봉투에 든다).
function base64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

function strip(m: Fields): Fields {
  const { v: _, ...rest } = m;
  return rest;
}

// ---- 디코딩 ----

// 대리가 받는 쪽(제어 → 대리). 차례 규칙: start 바로 다음 틀은 그 start의 자격 값 틀이어야 하고, stdin_digest가 있으면 그다음 틀은 stdin
// 값 틀이어야 하고, input_file이 있으면 그 뒤로 그 묶음의 조각 틀이 처음부터 끝까지 이어져야 한다. 세 틀은 그 자리 밖에 오지 않는다.
// terminate·count·clean은 seq 하나를 함께 쓰고 오름차순이다. 같거나 작은 seq는 효과(정리, 답) 전에 여기서 거절한다.
// 실행의 차례(실행 중의 start, 실행이 없는 renew)는 대리의 상태라 agent.ts가 본다.
export class ControlDecoder {
  private pending: StartMessage | null = null;
  // 자격 값까지 짝을 맞추고 stdin 값 틀이나 묶음의 조각을 기다리는 start.
  private half: ReceivedStart | null = null;
  // half가 기다리는 묶음. 쥐는 바이트는 묶음 하나까지다.
  private incoming: ExpectedArtifact | null = null;
  private lastSeq = 0;
  private failed: LinkError | null = null;

  // frames: 바이트 틀 디코더. 시험이 실제 디코더를 감싸 넘긴 값 배열의 원본을 볼 때만 준다.
  constructor(private readonly frames: { push(chunk: Uint8Array): WorkerDecodeStep; end(): WorkerDecodeStep } = createWorkerFrameDecoder()) {}

  // 조각을 넣고 완성된 메시지를 받는다. 거절하면 LinkError를 던지고, 그 뒤로는 같은 오류를 던진다.
  push(chunk: Uint8Array): ReceivedControl[] {
    return this.take(() => this.frames.push(chunk));
  }

  // 입력의 끝. 틀의 중간이거나 start가 값 틀을 기다리는 중이면 거절이다.
  end(): ReceivedControl[] {
    const out = this.take(() => this.frames.end());
    if (this.pending !== null || this.half !== null) {
      this.fail("link_out_of_order", out);
      throw this.failed!;
    }
    return out;
  }

  // 기다릴 틀이 남았으면 쥐고, 다 왔으면 낸다.
  private advance(start: ReceivedStart, out: ReceivedControl[]): void {
    const waits = awaitsStdin(start) || (start.input_file !== undefined && start.inputFile === undefined);
    this.half = waits ? start : null;
    if (!waits) out.push(start);
  }

  private take(read: () => WorkerDecodeStep): ReceivedControl[] {
    if (this.failed) throw this.failed;
    const step = read();
    const out: ReceivedControl[] = [];
    for (const frame of step.frames) {
      if (this.failed) {
        if (frame.kind === "credential") frame.credential.value.fill(0);
        else if (frame.kind === "value") frame.value.value.fill(0);
        else if (frame.kind === "artifact") frame.piece.bytes.fill(0);
        continue;
      }
      if (frame.kind === "credential") {
        const start = this.pending;
        this.pending = null;
        const { runId: id, digest, value } = frame.credential;
        if (start === null) this.fail("link_out_of_order", out, value);
        else if (id !== start.run_id || digest !== start.credential_digest || !digestMatches(value, digest)) this.fail("link_credential_mismatch", out, value);
        else this.advance({ ...start, credential: new CredentialValue(value) }, out);
        continue;
      }
      if (frame.kind === "value") {
        const start = this.half;
        const { id, digest, value } = frame.value;
        if (start === null || !awaitsStdin(start)) this.fail("link_out_of_order", out, value);
        else if (id !== start.run_id || digest !== start.stdin_digest || !digestMatches(value, digest)) this.fail("link_stdin_mismatch", out, value);
        else this.advance({ ...start, stdin: new StdinValue(value) }, out);
        continue;
      }
      if (frame.kind === "artifact") {
        const start = this.half;
        const { bytes } = frame.piece;
        if (start === null || start.input_file === undefined || awaitsStdin(start)) {
          this.fail("link_out_of_order", out, bytes);
          continue;
        }
        this.incoming ??= new ExpectedArtifact(start.run_id, start.input_file);
        const step = this.incoming.push(frame.piece);
        bytes.fill(0);
        if (step === "refused") this.fail("link_input_file_mismatch", out);
        else if (step !== "more") {
          this.incoming = null;
          this.advance({ ...start, inputFile: new InputFileValue(step) }, out);
        }
        continue;
      }
      if (this.pending !== null || this.half !== null) {
        this.fail("link_out_of_order", out);
        continue;
      }
      const message = checkControl(frame.envelope.value);
      if (message === "unknown") this.fail("link_unknown_message", out);
      else if (message === null) this.fail("link_bad_message", out);
      else if (message.type === "start") this.pending = message;
      else if (message.type === "renew") out.push(message);
      else if (message.seq <= this.lastSeq) this.fail("link_out_of_order", out);
      else {
        this.lastSeq = message.seq;
        out.push(message);
      }
    }
    if (!this.failed && step.rejected !== null) this.fail(step.rejected, out);
    if (this.failed) throw this.failed;
    return out;
  }

  // 거절과 함께 이미 꺼낸 값도 버린다(앞선 정상 start의 값이 거절된 step에 섞여 새지 않게).
  private fail(code: LinkErrorCode, out: ReceivedControl[], value?: Uint8Array): void {
    value?.fill(0);
    for (const message of out) if (message.type === "start") discardStart(message);
    if (this.half !== null) discardStart(this.half);
    this.incoming?.discard();
    this.incoming = null;
    out.length = 0;
    this.pending = null;
    this.half = null;
    this.failed = new LinkError(code);
  }
}

function awaitsStdin(start: ReceivedStart): boolean {
  return start.stdin_digest !== undefined && start.stdin === undefined;
}

type AgentFrames = Pick<ArtifactFrameDecoder, "push" | "end">;

function envelopesOnly(): AgentFrames {
  const decoder = createFrameDecoder();
  const read = ({ envelopes, rejected }: DecodeStep): ArtifactDecodeStep => ({ frames: envelopes.map((envelope) => ({ kind: "envelope", envelope })), rejected });
  return { push: (chunk) => read(decoder.push(chunk)), end: () => read(decoder.end()) };
}

// 제어가 받는 쪽(대리 → 제어). 값 틀은 받지 않는다(봉투만 받는 디코더라 값 틀은 frame_too_large로 거절된다). artifact가 참이면 결과 조각
// 틀도 받고, 그 실행의 output 뒤·exited 앞에서만 받는다. 한 실행의 묶음은 하나이고 처음부터 다시 보내기는 없다.
// 차례 규칙: hello가 맨 처음 한 번. 실행 하나의 말은 spawned → output* → exited|unconfirmed, 또는 not_spawned 하나이고,
// 한 실행의 말이 끝나기 전에 다른 실행의 말이 섞이지 않는다. output 합은 maxOutputBytes 이하이고 exited의 stdout_bytes와 같다.
// terminated·counted·cleaned의 seq는 오름차순이다. 어느 요청의 답인지(늦은 답, 없는 요청의 답)는 요청을 아는 제어가 따로 본다.
export class AgentDecoder {
  private readonly frames: AgentFrames;
  private greeted = false;
  private running: { runId: RunId; bytes: number; pieces: ArtifactAssembler | null; bundle: Uint8Array | null } | null = null;
  private lastSeq = 0;
  private failed: LinkError | null = null;

  // artifact: 이 연결의 start가 모두 artifact 칸을 싣는가. 결과 조각을 받을지와 exited에 artifact 칸이 있어야 하는지를 함께 정한다.
  constructor(
    private readonly maxOutputBytes: number = OUTPUT_MAX_BYTES,
    private readonly artifact: boolean = false,
  ) {
    this.frames = artifact ? createArtifactFrameDecoder() : envelopesOnly();
  }

  push(chunk: Uint8Array): ReceivedAgent[] {
    return this.take(() => this.frames.push(chunk));
  }

  end(): ReceivedAgent[] {
    return this.take(() => this.frames.end());
  }

  private take(read: () => ArtifactDecodeStep): ReceivedAgent[] {
    if (this.failed) throw this.failed;
    const step = read();
    const out: ReceivedAgent[] = [];
    for (const frame of step.frames) {
      const message = frame.kind === "artifact" ? null : checkAgent(frame.envelope.value);
      const bundle = this.running?.bundle ?? null;
      const problem =
        frame.kind === "artifact" ? this.piece(frame.piece) : message === "unknown" ? "link_unknown_message" : message === null ? "link_bad_message" : this.order(message);
      if (problem !== null) {
        this.failed = new LinkError(problem);
        throw this.failed;
      }
      if (message === null || message === "unknown") continue;
      out.push(message.type === "exited" && bundle !== null ? { ...message, bundle } : message);
    }
    if (step.rejected !== null) {
      this.failed = new LinkError(step.rejected);
      throw this.failed;
    }
    return out;
  }

  private piece(piece: ArtifactPiece): LinkErrorCode | null {
    const run = this.running;
    if (run === null || run.runId !== piece.runId || (run.pieces !== null && piece.offset === 0)) return "link_out_of_order";
    run.pieces ??= new ArtifactAssembler();
    const step = run.pieces.push(piece);
    if (step.kind === "done") run.bundle = step.bytes;
    return step.kind === "done" || step.kind === "more" ? null : "link_artifact_mismatch";
  }

  private order(message: AgentMessage): LinkErrorCode | null {
    if (message.type === "hello") {
      if (this.greeted) return "link_out_of_order";
      this.greeted = true;
      return null;
    }
    if (!this.greeted) return "link_out_of_order";
    switch (message.type) {
      case "terminated":
      case "counted":
      case "cleaned":
        if (message.seq <= this.lastSeq) return "link_out_of_order";
        this.lastSeq = message.seq;
        return null;
      case "spawned":
        if (this.running !== null) return "link_out_of_order";
        this.running = { runId: message.run_id, bytes: 0, pieces: null, bundle: null };
        return null;
      case "not_spawned":
        return this.running !== null ? "link_out_of_order" : null;
      case "output": {
        if (this.running?.runId !== message.run_id || this.running.pieces !== null) return "link_out_of_order";
        this.running.bytes += Buffer.from(message.data, "base64").length;
        return this.running.bytes > this.maxOutputBytes ? "link_output_mismatch" : null;
      }
      case "exited":
      case "unconfirmed": {
        if (this.running?.runId !== message.run_id) return "link_out_of_order";
        const { bytes, pieces, bundle } = this.running;
        this.running = null;
        const state = message.type === "exited" ? message.artifact : undefined;
        if (message.type === "exited" && (state !== undefined) !== this.artifact) return "link_bad_message";
        // 끝까지 오지 않은 묶음과, 말과 다른 묶음은 버리지 않고 거절한다.
        if ((pieces !== null) !== (state === "sent") || (pieces !== null && bundle === null)) return "link_artifact_mismatch";
        return message.type === "exited" && message.stdout_bytes !== bytes ? "link_output_mismatch" : null;
      }
    }
  }
}
