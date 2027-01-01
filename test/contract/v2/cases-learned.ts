// 배운 문장 묶음(src/contract/v2/learned.ts)의 표본 사례. cases.ts의 buildCases가 앞 묶음 사례 뒤에 붙인다.
// 문장과 경로는 꾸며 낸 값이고, 조각의 바이트는 v2.md "배운 문장 조회"의 묶음 모양을 손으로 적은 것이다. 요청 ID·nonce는 0x110~0x117, 문장과 입력의 ID는 0x118~0x11f를 쓴다.
import { createHash } from "node:crypto";
import { accept, type Expect, type V2Case, type Variant, variant } from "./case-kit.ts";
import { baseContext, type CaseContext, envelope, id, type Keys, nonceOf, NOW } from "./support.ts";

const OK: Expect & { ok: true } = { ok: true, handshake_after: null };
// 계약의 상수를 읽지 않고 숫자로 둔다: 상수가 바뀌면 표본이 어긋나야 한다.
const MAX = 32_768;
const ASK_MAX = 40;
const KEPT_MS = 2_592_000_000;
const HOUR_MS = 3_600_000;

const RULE_NOTE = id(0x118);
const FACT_NOTE = id(0x119);
const DROPPED_NOTE = id(0x11a);
const CLOSED_NOTE = id(0x11b);
const [FIRST_INPUT, SECOND_INPUT, THIRD_INPUT] = [id(0x11c), id(0x11d), id(0x11e)];

export const learnedBytes = (notes: readonly unknown[], erase: readonly string[]) => new TextEncoder().encode(JSON.stringify({ v: 1, ledger: "5e".repeat(32), notes, erase }));
export const learnedPiece = (bytes: Uint8Array) => ({ state: "chunk", bundle_digest: createHash("sha256").update(bytes).digest("hex"), chunk_b64url: Buffer.from(bytes).toString("base64url") });

// 문장 둘과 지울 번호 하나. 지울 번호는 accept/learned-fetch가 물은 것이다.
const TWO_NOTES = learnedBytes(
  [
    {
      note_id: FACT_NOTE,
      input_job_ids: [FIRST_INPUT],
      said_at: NOW - 2 * HOUR_MS,
      expires_at: NOW - 2 * HOUR_MS + KEPT_MS,
      kind: "fact",
      grade: "arranged",
      replaces: null,
      // base64url로 쓰면 -와 _가 모두 나오고 필요한 패딩이 = 하나인 글이다: 표준 base64로 읽거나 패딩을 허용하는 판독기를 가른다.
      sentence: "예시 앱은 '준비됐나요?'라는 질문에는 🟢로 답한다.",
    },
    {
      note_id: RULE_NOTE,
      input_job_ids: [THIRD_INPUT, SECOND_INPUT],
      said_at: NOW - HOUR_MS,
      expires_at: NOW - HOUR_MS + KEPT_MS,
      kind: "rule",
      grade: "said",
      replaces: "runbooks/example-app.md",
      sentence: "예시 앱의 알림은 10분 넘게 멈췄을 때만 보낸다.",
    },
  ],
  [DROPPED_NOTE],
);

export function buildLearnedCases(keys: Keys): V2Case[] {
  const fetchOf = (n: number, rejected: string[], ask: string[]) =>
    envelope(keys, { sender: "front-door", recipient: "supervisor", action: "learned_fetch", request_id: id(n), nonce: nonceOf(n) }, { rejected, ask });
  const fetchMsg = fetchOf(0x110, [], [RULE_NOTE, DROPPED_NOTE]);
  const rejectedMsg = fetchOf(0x111, [CLOSED_NOTE], []);
  // 감독: 인사가 끝났다. 조회라 접수가 닫혀 있어도, 세대를 몰라도 받는다.
  const atSupervisor = baseContext("supervisor", { handshake: "agreed", intake_open: false });
  // 현관: 인사가 끝났고 그 묻기 하나를 보내 기다린다. 답이 물은 본문을 되풀이하지 않으므로 본문은 보관하지 않는다.
  const atFront = (asked: ReturnType<typeof fetchOf>): CaseContext =>
    baseContext("front-door", { handshake: "agreed", intake_open: true, awaiting: { [asked.header.request_id]: { action: "learned_fetch", job: null } } });
  const answer = (n: number, asked: ReturnType<typeof fetchOf>, piece: unknown) =>
    envelope(keys, { sender: "supervisor", recipient: "front-door", action: "learned_chunk", request_id: id(n), nonce: nonceOf(n) }, { in_reply_to: asked.header.request_id, piece });

  const fetch = accept(keys, "learned-fetch", "현관이 배운 문장의 묶음을 묻고, 지워야 하는지 알고 싶은 번호 둘을 ask에 싣는다. 감독의 접수가 닫혀 있어도 받는다(조회)", "supervisor", atSupervisor, fetchMsg, OK);
  const fetchRejected = accept(keys, "learned-fetch-rejected", "관리자가 병합하지 않고 닫은 PR의 문장 번호를 rejected로 알린다. ask는 빈 배열이고 칸은 늘 싣는다", "supervisor", atSupervisor, rejectedMsg, OK);
  const chunk = accept(keys, "learned-chunk", "감독이 문장 둘과 지울 번호 하나의 묶음 전체를 조각 하나로 답한다. 물은 번호 가운데 erase에 없는 것은 그대로 둔다", "front-door", atFront(fetchMsg), answer(0x112, fetchMsg, learnedPiece(TWO_NOTES)), OK);
  const empty = accept(keys, "learned-chunk-empty", "기다리는 문장도 지울 번호도 없는 묶음. 답 없음(모름)과 다르다", "front-door", atFront(rejectedMsg), answer(0x113, rejectedMsg, learnedPiece(learnedBytes([], []))), OK);
  const held = accept(keys, "learned-chunk-held", "사본에서 되살린 장부의 대조가 끝나지 않아 지금은 줄 수 없다. 나중에 다시 묻는다", "front-door", atFront(fetchMsg), answer(0x114, fetchMsg, { state: "unavailable", reason: "held" }), OK);

  const on = (base: V2Case) => (v: Variant) => variant(keys, base, v);
  const pieceOf = (c: { message: { body: Record<string, unknown> } }) => c.message.body.piece as Record<string, unknown>;
  return [
    fetch,
    fetchRejected,
    chunk,
    empty,
    held,
    // ---- 묻기 ----
    on(fetch)({
      name: "learned-fetch-sentence-field",
      description: "묻기에 문장 칸(sentence). 현관은 번호만 싣는다",
      reason: "unknown_field",
      changed: ["message.body.sentence"],
      edit: (c) => void (c.message.body.sentence = "예시 앱은 켜진 뒤 1분 동안 준비 중이다."),
    }),
    on(fetch)({
      name: "learned-fetch-too-many",
      description: "ask가 41개. 40개를 넘으면 나눠 묻는다",
      reason: "body_malformed",
      changed: ["message.body.ask"],
      edit: (c) => void (c.message.body.ask = Array.from({ length: ASK_MAX + 1 }, (_, at) => id(at + 1))),
    }),
    on(fetch)({
      name: "learned-fetch-repeated",
      description: "ask에 같은 번호가 두 번",
      reason: "body_malformed",
      changed: ["message.body.ask"],
      edit: (c) => void (c.message.body.ask = [RULE_NOTE, RULE_NOTE]),
    }),
    on(fetch)({
      name: "learned-fetch-not-uuid",
      description: "ask의 번호가 대문자 UUID다. 소문자만 받는다",
      reason: "body_malformed",
      changed: ["message.body.ask"],
      edit: (c) => void (c.message.body.ask = [RULE_NOTE, DROPPED_NOTE.toUpperCase()]),
    }),
    on(fetch)({
      name: "learned-fetch-from-supervisor",
      description: "감독이 자기 키로 서명해 현관에게 낸 배운 문장 묻기. 묻는 쪽은 현관뿐이다",
      reason: "wrong_direction",
      changed: ["message.header.sender", "message.header.recipient", "context.expected_recipient", "keys"],
      edit: (c) => {
        c.message.header.sender = "supervisor";
        c.message.header.recipient = "front-door";
        c.context.expected_recipient = "front-door";
      },
    }),
    on(fetch)({
      name: "learned-fetch-policy-mismatch",
      description: "정책 revision이 어긋난 연결의 배운 문장 묻기",
      reason: "policy_mismatch",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "policy_mismatch"),
      signer: null,
    }),
    on(fetch)({
      name: "learned-fetch-before-handshake",
      description: "인사 전의 연결에 온 배운 문장 묻기",
      reason: "handshake_required",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "none"),
      signer: null,
    }),
    // ---- 답 ----
    on(chunk)({
      name: "learned-chunk-from-front-door",
      description: "현관이 자기 키로 서명해 감독에게 낸 배운 문장 조각. 답하는 쪽은 감독뿐이다",
      reason: "wrong_direction",
      changed: ["message.header.sender", "message.header.recipient", "context.expected_recipient", "keys"],
      edit: (c) => {
        c.message.header.sender = "front-door";
        c.message.header.recipient = "supervisor";
        c.context.expected_recipient = "supervisor";
      },
    }),
    on(chunk)({
      name: "learned-chunk-policy-mismatch",
      description: "정책 revision이 어긋난 연결에 온 배운 문장 조각",
      reason: "policy_mismatch",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "policy_mismatch"),
      signer: null,
    }),
    on(chunk)({
      name: "learned-chunk-not-awaited",
      description: "묻지 않은 연결에 온 배운 문장 조각",
      reason: "reply_mismatch",
      changed: ["context.awaiting"],
      edit: (c) => void (c.context.awaiting = {}),
      signer: null,
    }),
    on(chunk)({
      name: "learned-chunk-over-limit",
      description: "묶음이 상한 +1(32,769바이트)이다",
      reason: "body_malformed",
      changed: ["message.body.piece.chunk_b64url"],
      edit: (c) => void (pieceOf(c).chunk_b64url = Buffer.alloc(MAX + 1, 0x61).toString("base64url")),
    }),
    on(chunk)({
      name: "learned-chunk-short-digest",
      description: "묶음의 digest가 63자다. 소문자 16진 64자 전부여야 한다",
      reason: "body_malformed",
      changed: ["message.body.piece.bundle_digest"],
      edit: (c) => void (pieceOf(c).bundle_digest = (pieceOf(c).bundle_digest as string).slice(0, 63)),
    }),
    on(chunk)({
      name: "learned-chunk-padding",
      description: "조각이 패딩이 붙은 base64. 패딩 없는 base64url만 받는다",
      reason: "body_malformed",
      changed: ["message.body.piece.chunk_b64url"],
      edit: (c) => void (pieceOf(c).chunk_b64url = `${pieceOf(c).chunk_b64url as string}=`),
    }),
    on(held)({
      name: "learned-chunk-unknown-reason",
      description: "목록에 없는 까닭(not_configured). 배우기를 끈 감독은 까닭을 싣지 않고 답하지 않는다",
      reason: "body_malformed",
      changed: ["message.body.piece.reason"],
      edit: (c) => void (pieceOf(c).reason = "not_configured"),
    }),
    on(held)({
      name: "learned-chunk-error-text",
      description: "줄 수 없음에 오류의 글(detail). 원문을 싣는 칸은 없다",
      reason: "unknown_field",
      changed: ["message.body.piece.detail"],
      edit: (c) => void (pieceOf(c).detail = "ledger is not reconciled"),
    }),
  ];
}
