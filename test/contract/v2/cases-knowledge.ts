// 지식 글 묶음(src/contract/v2/knowledge.ts)의 표본 사례. cases.ts의 buildCases가 앞 묶음 사례 뒤에 붙인다.
// 커밋과 글은 꾸며 낸 값이고, 조각의 바이트는 v2.md "지식 글 조회"의 묶음 모양을 따른다. 요청 ID·nonce는 0x100~0x10f를 쓴다.
import { createHash } from "node:crypto";
import { accept, type Expect, type V2Case, type Variant, variant } from "./case-kit.ts";
import { baseContext, type CaseContext, envelope, id, type Keys, nonceOf } from "./support.ts";

const OK: Expect & { ok: true } = { ok: true, handshake_after: null };
// 계약의 상수를 읽지 않고 숫자로 둔다: 상수가 바뀌면 표본이 어긋나야 한다.
const CHUNK = 32_768;
const MAX = 262_144;
export const KNOWLEDGE_COMMIT = "3c".repeat(20);
const OTHER_COMMIT = "4d".repeat(20);

const bundleOf = (files: { path: string; text: string }[], leftOut: { path: string; reason: string }[]) =>
  new TextEncoder().encode(JSON.stringify({ v: 1, commit: KNOWLEDGE_COMMIT, files, left_out: leftOut }));

// 글 둘과 빠진 글 하나의 묶음. 조각 하나에 든다.
export const SMALL_KNOWLEDGE = bundleOf(
  [
    { path: "INDEX.md", text: "# 지식\n\n- [예시 앱이 멈췄을 때](runbooks/example-app.md)\n" },
    { path: "runbooks/example-app.md", text: "# 예시 앱이 멈췄을 때\n\n1. 상태를 본다.\n" },
  ],
  [{ path: "lessons/long-example.md", reason: "too_large" }],
);
// 상한 크기(262,144바이트)의 묶음. 글 30개이고, 마지막 글의 길이로 크기를 맞춘다.
const page = (n: number, length: number) => ({ path: `lessons/${String(n).padStart(2, "0")}.md`, text: "a".repeat(length) });
const pages = (last: number) => Array.from({ length: 30 }, (_, n) => page(n, n === 29 ? last : 8_700));
export const FULL_KNOWLEDGE = bundleOf(pages(MAX - bundleOf(pages(0), []).length), []);

export const knowledgePiece = (bytes: Uint8Array, at: number) => ({
  state: "chunk",
  commit: KNOWLEDGE_COMMIT,
  bundle_digest: createHash("sha256").update(bytes).digest("hex"),
  total: bytes.length,
  chunk_b64url: Buffer.from(bytes.subarray(at, at + CHUNK)).toString("base64url"),
});

export function buildKnowledgeCases(keys: Keys): V2Case[] {
  const fetchOf = (n: number, commit: string | null, offset: number) =>
    envelope(keys, { sender: "supervisor", recipient: "front-door", action: "knowledge_fetch", request_id: id(n), nonce: nonceOf(n) }, { commit, offset });
  const firstMsg = fetchOf(0x100, null, 0);
  const lastMsg = fetchOf(0x101, KNOWLEDGE_COMMIT, MAX - 1);
  // 현관: 인사가 끝났다. 조회라 접수가 닫혀 있어도, 세대를 몰라도 받는다.
  const atFront = baseContext("front-door", { handshake: "agreed", intake_open: false });
  // 감독: 인사가 끝났고 그 묻기 하나를 보내 본문과 함께 기다린다.
  const atSupervisor = (asked: ReturnType<typeof fetchOf>): CaseContext =>
    baseContext("supervisor", { handshake: "agreed", intake_open: true, awaiting: { [asked.header.request_id]: { action: "knowledge_fetch", job: null, body: asked.body } } });
  const answer = (n: number, asked: ReturnType<typeof fetchOf>, piece: unknown) => {
    const { commit, offset } = asked.body as { commit: string | null; offset: number };
    return envelope(keys, { sender: "front-door", recipient: "supervisor", action: "knowledge_chunk", request_id: id(n), nonce: nonceOf(n) }, { in_reply_to: asked.header.request_id, asked_commit: commit, offset, piece });
  };
  const unavailable = (n: number, asked: ReturnType<typeof fetchOf>, reason: string, description: string) =>
    accept(keys, `knowledge-chunk-${reason.replaceAll("_", "-")}`, description, "supervisor", atSupervisor(asked), answer(n, asked, { state: "unavailable", reason }), OK);

  const first = accept(keys, "knowledge-fetch", "감독이 병합된 지식 글의 묶음을 처음 묻는다. 커밋은 null이고 위치는 0이다. 현관의 접수가 닫혀 있어도 받는다(조회)", "front-door", atFront, firstMsg, OK);
  const last = accept(keys, "knowledge-fetch-last-byte", "앞 답에서 받은 커밋으로 상한 크기 묶음의 마지막 바이트 위치(262,143)를 묻는다. 받는 위치의 끝이다", "front-door", atFront, lastMsg, OK);
  const chunk = accept(keys, "knowledge-chunk", "현관이 묶음 전체를 조각 하나로 답한다. offset + 길이 = total이라 끝이다. 물은 커밋(null)을 되풀이하고, 묶음의 커밋은 piece에 싣는다", "supervisor", atSupervisor(firstMsg), answer(0x102, firstMsg, knowledgePiece(SMALL_KNOWLEDGE, 0)), OK);
  const nonfinal = accept(keys, "knowledge-chunk-nonfinal", "상한 크기(262,144바이트) 묶음의 첫 조각. 끝에 못 미치는 조각이라 32,768바이트를 꽉 채운다", "supervisor", atSupervisor(firstMsg), answer(0x103, firstMsg, knowledgePiece(FULL_KNOWLEDGE, 0)), OK);
  const lastByte = accept(keys, "knowledge-chunk-last-byte", "상한 크기 묶음의 마지막 1바이트 조각. 물은 커밋과 조각의 커밋이 같다", "supervisor", atSupervisor(lastMsg), answer(0x104, lastMsg, knowledgePiece(FULL_KNOWLEDGE, MAX - 1)), OK);
  const changed = unavailable(0x108, lastMsg, "changed", "물은 커밋의 묶음을 현관이 더 쥐고 있지 않다. 감독은 처음부터 다시 묻는다");
  const on = (base: V2Case) => (v: Variant) => variant(keys, base, v);
  const pieceOf = (c: { message: { body: Record<string, unknown> } }) => c.message.body.piece as Record<string, unknown>;
  const extra = (name: string, value: string, description: string): V2Case =>
    on(first)({ name: `knowledge-fetch-${name}-field`, description, reason: "unknown_field", changed: [`message.body.${name}`], edit: (c) => void (c.message.body[name] = value) });
  return [
    first,
    last,
    chunk,
    nonfinal,
    lastByte,
    unavailable(0x105, firstMsg, "not_configured", "현관에서 지식 글 조회가 꺼졌다"),
    unavailable(0x106, firstMsg, "read_failed", "현관이 GitHub에서 읽지 못했다(오류, 한도, 규칙과 다른 응답). 원인의 글은 싣지 않고, 다시 물어도 된다"),
    unavailable(0x107, firstMsg, "too_large", "글의 수나 합계가 상한을 넘어 묶음을 만들지 않았다"),
    changed,
    // ---- 묻기 ----
    extra("repository", "example-org/example-app", "묻기에 저장소 칸(repository). 읽을 저장소는 현관이 정한다"),
    extra("branch", "bot/draft", "묻기에 브랜치 칸(branch). 병합 전의 글을 가리킬 수 없다"),
    extra("path", "runbooks/example-app.md", "묻기에 경로 칸(path). 묶음 전체만 묻는다"),
    on(first)({
      name: "knowledge-fetch-token-field",
      description: "묻기에 비밀 이름의 칸(token). 현관은 자기 읽기 길만 쓴다",
      reason: "forbidden_field",
      changed: ["message.body.token"],
      edit: (c) => void (c.message.body.token = "x"),
    }),
    on(last)({
      name: "knowledge-fetch-short-commit",
      description: "커밋이 줄인 이름(7자)이다. 커밋은 40자 전부다",
      reason: "body_malformed",
      changed: ["message.body.commit"],
      edit: (c) => void (c.message.body.commit = KNOWLEDGE_COMMIT.slice(0, 7)),
    }),
    on(first)({
      name: "knowledge-fetch-first-not-at-zero",
      description: "커밋 없이 가운데 위치를 묻는다. 어느 커밋의 묶음인지 정하지 않은 묻기는 처음(0)뿐이다",
      reason: "body_malformed",
      changed: ["message.body.offset"],
      edit: (c) => void (c.message.body.offset = CHUNK),
    }),
    on(last)({
      name: "knowledge-fetch-offset-at-limit",
      description: "묶음 상한(262,144)과 같은 위치를 묻는다. 위치는 상한 미만이어야 한다",
      reason: "body_malformed",
      changed: ["message.body.offset"],
      edit: (c) => void (c.message.body.offset = MAX),
    }),
    on(first)({
      name: "knowledge-fetch-policy-mismatch",
      description: "정책 revision이 어긋난 연결의 지식 글 묻기",
      reason: "policy_mismatch",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "policy_mismatch"),
      signer: null,
    }),
    on(first)({
      name: "knowledge-fetch-before-handshake",
      description: "인사 전의 연결에 온 지식 글 묻기",
      reason: "handshake_required",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "none"),
      signer: null,
    }),
    on(first)({
      name: "knowledge-fetch-from-front-door",
      description: "현관이 자기 키로 서명해 감독에게 낸 지식 글 묻기. 묻는 쪽은 감독뿐이다",
      reason: "wrong_direction",
      changed: ["message.header.sender", "message.header.recipient", "context.expected_recipient", "keys"],
      edit: (c) => {
        c.message.header.sender = "front-door";
        c.message.header.recipient = "supervisor";
        c.context.expected_recipient = "supervisor";
      },
    }),
    // ---- 답의 방향과 대조 ----
    on(chunk)({
      name: "knowledge-chunk-from-supervisor",
      description: "감독이 자기 키로 서명해 현관에게 낸 지식 글 조각. 답하는 쪽은 현관뿐이다",
      reason: "wrong_direction",
      changed: ["message.header.sender", "message.header.recipient", "context.expected_recipient", "keys"],
      edit: (c) => {
        c.message.header.sender = "supervisor";
        c.message.header.recipient = "front-door";
        c.context.expected_recipient = "front-door";
      },
    }),
    on(chunk)({
      name: "knowledge-chunk-policy-mismatch",
      description: "정책 revision이 어긋난 연결에 온 지식 글 조각",
      reason: "policy_mismatch",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "policy_mismatch"),
      signer: null,
    }),
    on(chunk)({
      name: "knowledge-chunk-not-awaited",
      description: "묻지 않은 연결에 온 지식 글 조각",
      reason: "reply_mismatch",
      changed: ["context.awaiting"],
      edit: (c) => void (c.context.awaiting = {}),
      signer: null,
    }),
    on(chunk)({
      name: "knowledge-chunk-names-commit-for-first",
      description: "커밋 없이 물었는데 asked_commit에 묶음의 커밋을 적었다. 되풀이할 값은 물은 그대로(null)다",
      reason: "reply_mismatch",
      changed: ["message.body.asked_commit"],
      edit: (c) => void (c.message.body.asked_commit = KNOWLEDGE_COMMIT),
    }),
    on(changed)({
      name: "knowledge-chunk-unavailable-other-commit",
      description: "물은 커밋과 다른 커밋을 되풀이한 줄 수 없음 답",
      reason: "reply_mismatch",
      changed: ["message.body.asked_commit"],
      edit: (c) => void (c.message.body.asked_commit = OTHER_COMMIT),
    }),
    on(changed)({
      name: "knowledge-chunk-unavailable-other-offset",
      description: "물은 위치와 다른 위치를 되풀이한 줄 수 없음 답",
      reason: "reply_mismatch",
      changed: ["message.body.offset"],
      edit: (c) => void (c.message.body.offset = CHUNK),
    }),
    // ---- 조각 ----
    on(lastByte)({
      name: "knowledge-chunk-other-bundle",
      description: "물은 커밋을 되풀이했지만 조각은 다른 커밋의 묶음이다. 두 커밋의 글이 이어지지 않는다",
      reason: "body_malformed",
      changed: ["message.body.piece.commit"],
      edit: (c) => void (pieceOf(c).commit = OTHER_COMMIT),
    }),
    on(chunk)({
      name: "knowledge-chunk-short-nonfinal",
      description: "끝(total)에 못 미치는데 32,768바이트를 채우지 않은 조각",
      reason: "body_malformed",
      changed: ["message.body.piece.total"],
      edit: (c) => void (pieceOf(c).total = SMALL_KNOWLEDGE.length + 1),
    }),
    on(chunk)({
      name: "knowledge-chunk-past-total",
      description: "조각이 전체 크기를 넘는다(offset + 조각 길이 > total)",
      reason: "body_malformed",
      changed: ["message.body.piece.total"],
      edit: (c) => void (pieceOf(c).total = SMALL_KNOWLEDGE.length - 1),
    }),
    on(nonfinal)({
      name: "knowledge-chunk-total-over-limit",
      description: "전체 크기가 묶음 상한 +1(262,145). 조각은 꽉 찬 첫 조각 그대로다",
      reason: "body_malformed",
      changed: ["message.body.piece.total"],
      edit: (c) => void (pieceOf(c).total = MAX + 1),
    }),
    on(chunk)({
      name: "knowledge-chunk-bad-digest",
      description: "묶음의 digest가 소문자 16진 64자가 아니다",
      reason: "body_malformed",
      changed: ["message.body.piece.bundle_digest"],
      edit: (c) => void (pieceOf(c).bundle_digest = (pieceOf(c).bundle_digest as string).slice(0, 63)),
    }),
    on(chunk)({
      name: "knowledge-chunk-padded",
      description: "조각이 패딩이 붙은 base64. 패딩 없는 base64url만 받는다",
      reason: "body_malformed",
      changed: ["message.body.piece.chunk_b64url"],
      edit: (c) => void (pieceOf(c).chunk_b64url = `${pieceOf(c).chunk_b64url as string}=`),
    }),
    on(changed)({
      name: "knowledge-chunk-unknown-reason",
      description: "목록에 없는 까닭(repository_not_found). 까닭은 넷뿐이다",
      reason: "body_malformed",
      changed: ["message.body.piece.reason"],
      edit: (c) => void (pieceOf(c).reason = "repository_not_found"),
    }),
    on(changed)({
      name: "knowledge-chunk-with-error-text",
      description: "줄 수 없음에 오류의 글(detail). 원문을 싣는 칸은 없다",
      reason: "unknown_field",
      changed: ["message.body.piece.detail"],
      edit: (c) => void (pieceOf(c).detail = "404 Not Found"),
    }),
  ];
}
