// 이 판의 서명 봉투. 모양과 서명 규칙은 v1과 같다: { header, signature, body }, 서명은 머리 정규 직렬화의 Ed25519, 본문은
// header.body_digest로 묶는다. 정규화·digest·주체 이름은 v1 공개 면의 것을 그대로 써서 한 벌이다.
// 검증 순서와 거절 사유도 v1의 verifyEnvelope와 같다(src/contract/v1/envelope.ts의 머리 주석). 다른 점:
// - contract가 이 판의 이름이 아니면 contract_mismatch다. v1 봉투는 여기서, 이 판의 봉투는 v1 검증에서 contract_mismatch로 갈린다.
//   받는 쪽은 머리의 contract로 검증기를 고른다.
// - 정지 세대는 늘 정확 일치다(올리는 동작이 없다). 정지 세대 맞춤은 v1의 것을 그대로 쓴다.
// - 다섯 동작 모두 받는 쪽이 아는 실행에 묶인다(모르면 unknown_run).
// VerifyContext·NonceStore는 v1의 것이라 같은 연결의 v1 봉투와 같은 nonce 기록·정지 세대·실행 세대를 쓴다.
import { type KeyObject, sign, verify } from "node:crypto";
import {
  canonicalJson,
  digestOf,
  FORBIDDEN_FIELD_NAMES,
  limits,
  parsePrincipal,
  type Principal,
  type RejectReason,
  SealError,
  type VerifyContext,
} from "../v1/index.ts";
import { ACTION_SPECS, type Action, type Bodies, isAction } from "./actions.ts";
import { BodyReject, type Header, parseHeader } from "./header.ts";
import { CONTRACT } from "./limits.ts";
import { isPlainObject, SchemaError } from "./schema.ts";

export interface Envelope {
  header: Header;
  signature: string;
  body: unknown;
}

export type Verified = {
  [A in Action]: { ok: true; action: A; header: Header; body: Bodies[A]; sender: Principal; recipient: Principal };
}[Action];
export type Rejected = { ok: false; reason: RejectReason };

const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;
const reject = (reason: RejectReason): Rejected => ({ ok: false, reason });

export function signingBytes(header: Header): Uint8Array {
  return new TextEncoder().encode(canonicalJson(header));
}

const FORBIDDEN = new Set<string>(FORBIDDEN_FIELD_NAMES);
const normalizeName = (name: string) => name.toLowerCase().replace(/[-_\s]/g, "");
function hasForbidden(value: unknown, depth = 0): boolean {
  if (depth > 32 || typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.some((item) => hasForbidden(item, depth + 1));
  return Object.entries(value).some(([key, inner]) => FORBIDDEN.has(normalizeName(key)) || hasForbidden(inner, depth + 1));
}

function parseBody(action: Action, body: unknown, header: Header): unknown {
  return ACTION_SPECS[action].parse(body, "body", { header });
}

function bodyFault(error: unknown): RejectReason {
  if (error instanceof BodyReject) return error.reason;
  if (error instanceof SchemaError) return error.fault === "unknown" ? "unknown_field" : "body_malformed";
  throw error;
}

export async function verifySessionEnvelope(raw: unknown, ctx: VerifyContext): Promise<Verified | Rejected> {
  // 1. 모양
  if (!isPlainObject(raw)) return reject("malformed");
  for (const key of Object.keys(raw)) if (!["header", "signature", "body"].includes(key)) return reject("unknown_field");
  if (!Object.hasOwn(raw, "header") || !Object.hasOwn(raw, "signature") || !Object.hasOwn(raw, "body")) return reject("malformed");
  const rawHeader = raw.header;
  if (!isPlainObject(rawHeader)) return reject("malformed");
  if (rawHeader.contract !== CONTRACT) return reject("contract_mismatch");
  if (!isAction(rawHeader.action)) return reject("unknown_action");
  let header: Header;
  try {
    header = parseHeader(rawHeader, "header");
  } catch (error) {
    return reject(error instanceof SchemaError && error.fault === "unknown" ? "unknown_field" : "malformed");
  }
  const sender = parsePrincipal(header.sender);
  const recipient = parsePrincipal(header.recipient);
  if (!sender || !recipient) return reject("malformed");
  const action = header.action as Action;
  const spec = ACTION_SPECS[action];

  // 2. 서명
  const key = ctx.publicKeyFor(header.sender);
  if (!key) return reject("unknown_sender");
  const signature = raw.signature;
  if (typeof signature !== "string" || !SIGNATURE.test(signature)) return reject("bad_signature");
  const signatureBytes = Buffer.from(signature, "base64url");
  if (signatureBytes.length !== 64 || signatureBytes.toString("base64url") !== signature) return reject("bad_signature");
  if (!verify(null, signingBytes(header), key, signatureBytes)) return reject("bad_signature");

  // 3. 방향과 받는 쪽
  if (sender.kind !== spec.from || recipient.kind !== spec.to) return reject("wrong_direction");
  if (header.recipient !== ctx.expectedRecipient) return reject("wrong_recipient");

  // 4. 시한(v1과 같은 경계)
  const lifetime = header.expires_at - header.issued_at;
  if (lifetime <= 0 || lifetime > limits.MESSAGE_TTL_MAX_MS) return reject("lifetime_invalid");
  if (header.issued_at > ctx.now + limits.CLOCK_SKEW_MS) return reject("not_yet_valid");
  if (header.expires_at <= ctx.now) return reject("expired");

  // 5. 본문
  let bodyDigest: string;
  try {
    bodyDigest = digestOf(raw.body);
  } catch {
    return reject("body_malformed");
  }
  if (bodyDigest !== header.body_digest) return reject("digest_mismatch");
  if (hasForbidden(raw.body)) return reject("forbidden_field");
  let body: unknown;
  try {
    body = parseBody(action, raw.body, header);
  } catch (error) {
    return reject(bodyFault(error));
  }

  // 6. 세대: 정지 세대는 정확 일치, 실행은 받는 쪽이 아는 실행의 세대와 같아야 한다.
  if (ctx.stopGeneration === null || header.stop_generation !== ctx.stopGeneration) return reject("stop_generation_mismatch");
  const known = ctx.runGeneration((body as { run_id: string }).run_id);
  if (known === undefined) return reject("unknown_run");
  if (known !== header.run_generation) return reject("run_generation_mismatch");

  // 7. nonce
  if (!(await ctx.nonces.consume(header.sender, header.nonce, header.expires_at))) return reject("replayed");

  return { ok: true, action, header, body, sender, recipient } as Verified;
}

export interface SealInput<A extends Action> {
  sender: string;
  recipient: string;
  action: A;
  request_id: string;
  stop_generation: number;
  run_generation: number;
  issued_at: number;
  nonce: string;
  body: Bodies[A];
}

// 계약에 맞는 봉투만 만든다(v1 sealEnvelope와 같은 태도, 같은 SealError). 수명은 v1의 내는 쪽 기본값 MESSAGE_TTL_MS다.
export function sealSessionEnvelope<A extends Action>(input: SealInput<A>, privateKey: KeyObject): Envelope {
  const spec = ACTION_SPECS[input.action];
  let digest: string;
  try {
    digest = digestOf(input.body);
  } catch {
    throw new SealError("body_malformed");
  }
  let header: Header;
  try {
    header = parseHeader(
      {
        contract: CONTRACT,
        sender: input.sender,
        recipient: input.recipient,
        action: input.action,
        request_id: input.request_id,
        stop_generation: input.stop_generation,
        run_generation: input.run_generation,
        body_digest: digest,
        issued_at: input.issued_at,
        expires_at: input.issued_at + limits.MESSAGE_TTL_MS,
        nonce: input.nonce,
      },
      "header",
    );
  } catch {
    throw new SealError("malformed");
  }
  const sender = parsePrincipal(header.sender);
  const recipient = parsePrincipal(header.recipient);
  if (!sender || !recipient) throw new SealError("malformed");
  if (sender.kind !== spec.from || recipient.kind !== spec.to) throw new SealError("wrong_direction");
  if (hasForbidden(input.body)) throw new SealError("forbidden_field");
  try {
    parseBody(input.action, input.body, header);
  } catch (error) {
    throw new SealError(bodyFault(error));
  }
  return signUnchecked(header, input.body, privateKey);
}

// 검사 없이 서명한다. 거절 사례를 만드는 시험에만 쓴다(index.ts가 내보내지 않는다).
export function signUnchecked(header: Header, body: unknown, privateKey: KeyObject): Envelope {
  const signature = sign(null, signingBytes(header), privateKey).toString("base64url");
  return { header, signature, body };
}
