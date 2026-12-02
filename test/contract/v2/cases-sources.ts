// 입력 원문 묶음(src/contract/v2/sources.ts)의 표본 사례. cases.ts의 buildCases가 마지막에 붙인다.
// 짧은 원문은 입력 묶음의 제출 예(accept/input-submit)와 같은 B-F05 공용 벡터라 한 입력을 제출 → 묻기 → 조각 답까지 따라갈 수 있다.
// 상한 크기 원문은 꾸며 낸 B-F05 입력 자료(65,536바이트)다. 요청 ID·nonce는 0xc0~0xcf, 상한 원문의 입력·참조 ID는 0xd0~0xdf를 쓴다.
import { SOURCE_CHUNK_MAX_BYTES, SOURCE_MAX_BYTES } from "../../../src/contract/v2/limits.ts";
import { sourceDigestOf, sourcePieceOf } from "../../../src/contract/v2/sources.ts";
import { accept, type Expect, type V2Case, type Variant, variant } from "./case-kit.ts";
import { INPUT_JOB, SOURCE_CONTENT, SOURCE_REF_EXAMPLE } from "./cases-inputs.ts";
import { baseContext, type CaseContext, envelope, id, type Keys, nonceOf } from "./support.ts";

const OK: Expect & { ok: true } = { ok: true, handshake_after: null };

// 상한 크기(65,536바이트)의 B-F05 입력 자료. 요청 글은 "a" 32,749개, "가" 10,918개, "a" 하나라 세 바이트 글자 "가" 하나가
// 바이트 32,767~32,769에 놓여 첫 조각의 끝(32,768)을 걸친다. 조각은 글자가 아니라 바이트로 자른다.
export const FULL_SOURCE = new TextEncoder().encode(JSON.stringify({ v: 1, request: `${"a".repeat(32_749)}${"가".repeat(10_918)}a`, quoted: [] }));
if (FULL_SOURCE.length !== SOURCE_MAX_BYTES) throw new Error("상한 원문의 크기가 SOURCE_MAX_BYTES와 다르다");
const FULL_INPUT_JOB = id(0xd0);
const FULL_REF = `originals/${id(0xd1)}`;
const OTHER_INPUT_JOB = id(0xd2);
const OTHER_REF = `originals/${id(0xd3)}`;

export function buildSourceCases(keys: Keys): V2Case[] {
  const fetchOf = (n: number, inputJobId: string, ref: string, content: Uint8Array, offset: number) =>
    envelope(
      keys,
      { sender: "supervisor", recipient: "front-door", action: "source_fetch", request_id: id(n), nonce: nonceOf(n) },
      { input_job_id: inputJobId, source_ref: ref, source_digest: sourceDigestOf(content), offset },
    );
  const answer = (n: number, asked: ReturnType<typeof fetchOf>, piece: unknown) =>
    envelope(
      keys,
      { sender: "front-door", recipient: "supervisor", action: "source_chunk", request_id: id(n), nonce: nonceOf(n) },
      { in_reply_to: asked.header.request_id, ...(asked.body as Record<string, unknown>), piece },
    );
  // 현관: 인사가 끝났다. 조회라 세대는 몰라도 된다.
  const atFront = (over: Partial<CaseContext> = {}) => baseContext("front-door", { handshake: "agreed", intake_open: true, ...over });
  // 감독: 인사가 끝났고 그 묻기 하나를 보내 본문과 함께 기다린다.
  const atSupervisor = (asked: ReturnType<typeof fetchOf>, over: Partial<CaseContext> = {}) =>
    baseContext("supervisor", { handshake: "agreed", intake_open: true, awaiting: { [asked.header.request_id]: { action: "source_fetch", job: null, body: asked.body } }, ...over });

  const fetchMsg = fetchOf(0xc0, INPUT_JOB, SOURCE_REF_EXAMPLE.ref, SOURCE_CONTENT, 0);
  const fullFirstMsg = fetchOf(0xc1, FULL_INPUT_JOB, FULL_REF, FULL_SOURCE, 0);
  const fullLastMsg = fetchOf(0xc2, FULL_INPUT_JOB, FULL_REF, FULL_SOURCE, SOURCE_MAX_BYTES - 1);

  const fetch = accept(
    keys,
    "source-fetch",
    "감독이 배정할 입력 하나(accept/input-submit의 job_id)의 원문 첫 조각(offset 0)을 그 제출의 참조·원문 digest로 묻는다. 대화·경로·자격·새 만료는 싣지 않는다",
    "front-door",
    atFront(),
    fetchMsg,
    OK,
  );
  const chunk = accept(
    keys,
    "source-chunk",
    "현관이 원문(B-F05 공용 벡터 53바이트) 전체를 조각 하나로 답한다. offset + 길이 = total이라 끝이다. 감독은 그 SHA-256을 장부의 원문 digest와 대조한다",
    "supervisor",
    atSupervisor(fetchMsg),
    answer(0xc3, fetchMsg, sourcePieceOf(SOURCE_CONTENT, 0)),
    OK,
  );
  const nonfinal = accept(
    keys,
    "source-chunk-nonfinal",
    "상한 크기(65,536바이트) 원문의 첫 조각. 끝에 못 미치는 조각이라 32,768바이트를 꽉 채운다. 세 바이트 글자 하나가 이 조각의 끝을 걸친다(바이트로 자른다)",
    "supervisor",
    atSupervisor(fullFirstMsg),
    answer(0xc4, fullFirstMsg, sourcePieceOf(FULL_SOURCE, 0)),
    OK,
  );
  const lastFetch = accept(
    keys,
    "source-fetch-last-byte",
    "상한 크기 원문의 마지막 바이트 위치(65,535)를 묻는다. 받는 위치의 끝이다",
    "front-door",
    atFront(),
    fullLastMsg,
    OK,
  );
  const lastChunk = accept(
    keys,
    "source-chunk-last-byte",
    "상한 크기 원문의 마지막 1바이트 조각(total = 65,536, offset + 길이 = total)",
    "supervisor",
    atSupervisor(fullLastMsg),
    answer(0xc5, fullLastMsg, sourcePieceOf(FULL_SOURCE, SOURCE_MAX_BYTES - 1)),
    OK,
  );
  const unavailable = accept(
    keys,
    "source-chunk-unavailable",
    "현관이 이 원문을 주지 않는다(미발행·다른 대화·다른 참조나 지문·삭제·잊음·기한 경과·정지를 가르지 않는 한 값). 답이 없는 것(모름)과는 다른 값이다",
    "supervisor",
    atSupervisor(fetchMsg),
    answer(0xc6, fetchMsg, { state: "unavailable" }),
    OK,
  );
  const closedFetchMsg = fetchOf(0xc7, INPUT_JOB, SOURCE_REF_EXAMPLE.ref, SOURCE_CONTENT, 0);
  const closedFetch = accept(
    keys,
    "source-fetch-intake-closed",
    "현관의 접수가 닫혀 있어도 묻기 봉투는 받는다(조회). 닫힌 접수에서 현관 처리기는 원문을 내주지 않는다",
    "front-door",
    atFront({ intake_open: false }),
    closedFetchMsg,
    OK,
  );
  const closedUnavailable = accept(
    keys,
    "source-chunk-unavailable-intake-closed",
    "감독의 접수가 닫혀 있어도 답 봉투는 받는다(조회). 닫힌 접수에서 감독은 도착한 바이트를 쓰지 않는다",
    "supervisor",
    atSupervisor(closedFetchMsg, { intake_open: false }),
    answer(0xc8, closedFetchMsg, { state: "unavailable" }),
    OK,
  );

  const on = (base: V2Case) => (v: Variant) => variant(keys, base, v);
  const piece = (c: { message: { body: Record<string, unknown> } }) => c.message.body.piece as Record<string, unknown>;
  return [
    fetch,
    chunk,
    nonfinal,
    lastFetch,
    lastChunk,
    unavailable,
    closedFetch,
    closedUnavailable,
    // ---- 방향·연결·세대 ----
    on(fetch)({
      name: "source-fetch-from-front-door",
      description: "현관이 자기 키로 서명해 감독에게 낸 원문 묻기. 묻는 쪽은 감독뿐이다",
      reason: "wrong_direction",
      changed: ["message.header.sender", "message.header.recipient", "context.expected_recipient", "keys"],
      edit: (c) => {
        c.message.header.sender = "front-door";
        c.message.header.recipient = "supervisor";
        c.context.expected_recipient = "supervisor";
      },
    }),
    on(chunk)({
      name: "source-chunk-from-supervisor",
      description: "감독이 자기 키로 서명해 현관에게 낸 원문 조각. 답하는 쪽은 현관뿐이다",
      reason: "wrong_direction",
      changed: ["message.header.sender", "message.header.recipient", "context.expected_recipient", "keys"],
      edit: (c) => {
        c.message.header.sender = "supervisor";
        c.message.header.recipient = "front-door";
        c.context.expected_recipient = "front-door";
      },
    }),
    on(fetch)({
      name: "source-fetch-before-handshake",
      description: "인사가 끝나지 않은 연결의 원문 묻기",
      reason: "handshake_required",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "none"),
      signer: null,
    }),
    on(fetch)({
      name: "source-fetch-policy-mismatch",
      description: "정책 revision이 어긋난 연결의 원문 묻기. 원문은 뜻이 고정된 사실이 아니라 받지 않는다",
      reason: "policy_mismatch",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "policy_mismatch"),
      signer: null,
    }),
    on(chunk)({
      name: "source-chunk-policy-mismatch",
      description: "정책 revision이 어긋난 연결에 온 원문 조각",
      reason: "policy_mismatch",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "policy_mismatch"),
      signer: null,
    }),
    on(fetch)({
      name: "source-fetch-with-stop-generation",
      description: "원문 묻기에 정지 세대 칸. 조회는 세대를 싣지 않는다",
      reason: "unknown_field",
      changed: ["message.body.stop_generation"],
      edit: (c) => void (c.message.body.stop_generation = 7),
    }),
    on(chunk)({
      name: "source-chunk-with-execution-generation",
      description: "원문 조각에 실행 세대 칸. 조회는 세대를 싣지 않는다",
      reason: "unknown_field",
      changed: ["message.body.execution_generation"],
      edit: (c) => void (c.message.body.execution_generation = 3),
    }),
    // ---- 묻기의 꼴과 기다림의 대조 ----
    on(fetch)({
      name: "source-fetch-bad-ref",
      description: "참조 칸에 저장소가 발행한 꼴(<저장소>/<UUID>)이 아닌 값",
      reason: "body_malformed",
      changed: ["message.body.source_ref"],
      edit: (c) => void (c.message.body.source_ref = "originals/not-a-uuid"),
    }),
    on(fetch)({
      name: "source-fetch-without-digest",
      description: "원문 digest 없는 묻기. 현관이 자기 발행 기록과 대조할 지문이 없다",
      reason: "body_malformed",
      changed: ["message.body.source_digest"],
      edit: (c) => void delete c.message.body.source_digest,
    }),
    on(lastFetch)({
      name: "source-fetch-offset-at-limit",
      description: "원문 상한(65,536)과 같은 위치를 묻는다. 위치는 상한 미만이어야 한다",
      reason: "body_malformed",
      changed: ["message.body.offset"],
      edit: (c) => void (c.message.body.offset = SOURCE_MAX_BYTES),
    }),
    on(fetch)({
      name: "source-fetch-with-content",
      description: "묻기에 내용 칸을 실음. 원문은 현관의 조각 답(piece) 한 자리로만 오간다",
      reason: "unknown_field",
      changed: ["message.body.chunk_b64url"],
      edit: (c) => void (c.message.body.chunk_b64url = "YQ"),
    }),
    on(chunk)({
      name: "source-chunk-not-awaited",
      description: "묻지 않은 연결에 온 원문 조각. 감독은 이 바이트를 쓰지 않는다",
      reason: "reply_mismatch",
      changed: ["context.awaiting"],
      edit: (c) => void (c.context.awaiting = {}),
      signer: null,
    }),
    on(chunk)({
      name: "source-chunk-other-input",
      description: "물은 입력과 다른 input_job_id를 되풀이한 조각",
      reason: "reply_mismatch",
      changed: ["message.body.input_job_id"],
      edit: (c) => void (c.message.body.input_job_id = OTHER_INPUT_JOB),
    }),
    on(unavailable)({
      name: "source-chunk-unavailable-other-ref",
      description: "물은 참조와 다른 참조를 되풀이한 줄 수 없음 답. 그 묻기의 확정된 '줄 수 없음'이 아니다",
      reason: "reply_mismatch",
      changed: ["message.body.source_ref"],
      edit: (c) => void (c.message.body.source_ref = OTHER_REF),
    }),
    on(chunk)({
      name: "source-chunk-other-digest",
      description: "물은 원문 digest와 다른 digest를 되풀이한 조각",
      reason: "reply_mismatch",
      changed: ["message.body.source_digest"],
      edit: (c) => void (c.message.body.source_digest = "e".repeat(64)),
    }),
    on(unavailable)({
      name: "source-chunk-unavailable-other-offset",
      description: "위치 0을 물은 묻기에 위치 1을 되풀이한 줄 수 없음 답",
      reason: "reply_mismatch",
      changed: ["message.body.offset"],
      edit: (c) => void (c.message.body.offset = 1),
    }),
    // ---- 조각 ----
    on(nonfinal)({
      name: "source-chunk-total-over-limit",
      description: "전체 크기가 원문 상한 +1(65,537). 조각은 꽉 찬 첫 조각 그대로다",
      reason: "body_malformed",
      changed: ["message.body.piece.total"],
      edit: (c) => void (piece(c).total = SOURCE_MAX_BYTES + 1),
    }),
    on(chunk)({
      name: "source-chunk-past-total",
      description: "조각이 전체 크기를 넘는다(offset + 조각 길이 > total)",
      reason: "body_malformed",
      changed: ["message.body.piece.total"],
      edit: (c) => void (piece(c).total = SOURCE_CONTENT.length - 1),
    }),
    on(chunk)({
      name: "source-chunk-padded",
      description: "조각이 패딩이 붙은 base64. 같은 바이트의 표기를 하나로 고정하려고 패딩 없는 base64url만 받는다",
      reason: "body_malformed",
      changed: ["message.body.piece.chunk_b64url"],
      edit: (c) => void (piece(c).chunk_b64url = `${piece(c).chunk_b64url as string}=`),
    }),
    on(unavailable)({
      name: "source-chunk-unavailable-reason",
      description: "줄 수 없음에 사유 칸(expired). 사유를 가르면 다른 대화의 입력이 있었는지가 샌다",
      reason: "unknown_field",
      changed: ["message.body.piece.reason"],
      edit: (c) => void (piece(c).reason = "expired"),
    }),
    on(chunk)({
      name: "source-chunk-short-nonfinal",
      description: `끝(total)에 못 미치는데 ${SOURCE_CHUNK_MAX_BYTES}바이트를 채우지 않은 조각. 끝 표시는 offset + 길이 = total 하나라 덜 찬 조각은 끝이어야 한다`,
      reason: "body_malformed",
      changed: ["message.body.piece.total"],
      edit: (c) => void (piece(c).total = SOURCE_CONTENT.length + 1),
    }),
    on(chunk)({
      name: "source-chunk-with-last",
      description: "조각에 따로 끝 표시 칸(last). 끝은 offset + 길이 = total로만 정한다",
      reason: "unknown_field",
      changed: ["message.body.piece.last"],
      edit: (c) => void (piece(c).last = true),
    }),
  ];
}
