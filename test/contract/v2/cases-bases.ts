// 저장소 기준 묶음(src/contract/v2/bases.ts)의 표본 사례. cases.ts의 buildCases가 앞 묶음 사례 뒤에 붙인다.
// 저장소와 커밋은 꾸며 낸 값이다. 요청 ID·nonce는 0xe0~0xef를 쓴다.
import { accept, type Expect, type V2Case, type Variant, variant } from "./case-kit.ts";
import { baseContext, type CaseContext, envelope, id, type Keys, nonceOf } from "./support.ts";

const OK: Expect & { ok: true } = { ok: true, handshake_after: null };
const REPOSITORY = "example-org/example-app";
const PINNED = { state: "pinned", repository_id: 1_234_567, commit: "1a".repeat(20), tree: "2b".repeat(20) };

export function buildBaseCases(keys: Keys): V2Case[] {
  const lookup = envelope(keys, { sender: "supervisor", recipient: "front-door", action: "base_lookup", request_id: id(0xe0), nonce: nonceOf(0xe0) }, { repository: REPOSITORY });
  // 현관: 인사가 끝났다. 조회라 접수가 닫혀 있어도, 세대를 몰라도 받는다.
  const atFront = baseContext("front-door", { handshake: "agreed", intake_open: false });
  // 감독: 인사가 끝났고 그 묻기 하나를 보내 본문과 함께 기다린다.
  const atSupervisor: CaseContext = baseContext("supervisor", { handshake: "agreed", intake_open: true, awaiting: { [lookup.header.request_id]: { action: "base_lookup", job: null, body: lookup.body } } });
  const replyOf = (n: number, base: Record<string, unknown>) =>
    envelope(keys, { sender: "front-door", recipient: "supervisor", action: "base_reply", request_id: id(n), nonce: nonceOf(n) }, { in_reply_to: lookup.header.request_id, repository: REPOSITORY, base });
  const unavailable = (n: number, reason: string, description: string) =>
    accept(keys, `base-reply-${reason.replaceAll("_", "-")}`, description, "supervisor", atSupervisor, replyOf(n, { state: "unavailable", reason }), OK);

  const asked = accept(keys, "base-lookup", "감독이 저장소 하나의 기준을 묻는다. 칸은 저장소 이름 하나이고, 현관의 접수가 닫혀 있어도 받는다(조회)", "front-door", atFront, lookup, OK);
  const pinned = accept(keys, "base-reply-pinned", "현관이 물은 저장소를 되풀이하고 기본 브랜치 끝의 커밋과 그 커밋의 트리로 답한다", "supervisor", atSupervisor, replyOf(0xe1, PINNED), OK);
  const refused = unavailable(0xe2, "repository_not_allowed", "현관의 정책이 이 저장소를 허용하지 않는다");
  const on = (base: V2Case) => (v: Variant) => variant(keys, base, v);
  const L = on(asked);
  const P = on(pinned);
  const U = on(refused);
  const baseOf = (c: { message: { body: Record<string, unknown> } }) => c.message.body.base as Record<string, unknown>;
  return [
    asked,
    pinned,
    refused,
    unavailable(0xe3, "not_configured", "현관이 저장소를 읽는 기능이 꺼졌다"),
    unavailable(0xe4, "read_failed", "현관이 GitHub에서 읽지 못했다(오류, 한도, 규칙과 다른 응답). 원인의 글은 싣지 않고, 다시 물어도 된다"),
    L({
      name: "base-lookup-branch-field",
      description: "묻기에 브랜치 칸(branch). 어느 브랜치의 끝인지는 현관이 정한다",
      reason: "unknown_field",
      changed: ["message.body.branch"],
      edit: (c) => void (c.message.body.branch = "main"),
    }),
    L({
      name: "base-lookup-commit-field",
      description: "묻기에 커밋 칸(commit). 부른 쪽이 고른 커밋을 확인해 주는 조회가 아니다",
      reason: "unknown_field",
      changed: ["message.body.commit"],
      edit: (c) => void (c.message.body.commit = PINNED.commit),
    }),
    L({
      name: "base-lookup-token-field",
      description: "묻기에 비밀 이름의 칸(token). 현관은 자기 읽기 길만 쓴다",
      reason: "forbidden_field",
      changed: ["message.body.token"],
      edit: (c) => void (c.message.body.token = "x"),
    }),
    L({
      name: "base-lookup-address",
      description: "저장소 이름 자리에 주소. 이름은 소유 계정과 저장소 두 마디뿐이다",
      reason: "body_malformed",
      changed: ["message.body.repository"],
      edit: (c) => void (c.message.body.repository = `https://github.com/${REPOSITORY}`),
    }),
    L({
      name: "base-lookup-policy-mismatch",
      description: "정책 revision이 어긋난 연결의 기준 묻기. 어느 저장소를 허용하는지가 정책이라 받지 않는다",
      reason: "policy_mismatch",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "policy_mismatch"),
      signer: null,
    }),
    L({
      name: "base-lookup-before-handshake",
      description: "인사 전의 연결에 온 기준 묻기",
      reason: "handshake_required",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "none"),
      signer: null,
    }),
    L({
      name: "base-lookup-from-front-door",
      description: "현관이 자기 키로 서명해 감독에게 낸 기준 묻기. 묻는 쪽은 감독뿐이다",
      reason: "wrong_direction",
      changed: ["message.header.sender", "message.header.recipient", "context.expected_recipient", "keys"],
      edit: (c) => {
        c.message.header.sender = "front-door";
        c.message.header.recipient = "supervisor";
        c.context.expected_recipient = "supervisor";
      },
    }),
    P({
      name: "base-reply-from-supervisor",
      description: "감독이 자기 키로 서명해 현관에게 낸 기준 답. 답하는 쪽은 현관뿐이다",
      reason: "wrong_direction",
      changed: ["message.header.sender", "message.header.recipient", "context.expected_recipient", "keys"],
      edit: (c) => {
        c.message.header.sender = "supervisor";
        c.message.header.recipient = "front-door";
        c.context.expected_recipient = "front-door";
      },
    }),
    P({
      name: "base-reply-policy-mismatch",
      description: "정책 revision이 어긋난 연결에 온 기준 답",
      reason: "policy_mismatch",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "policy_mismatch"),
      signer: null,
    }),
    P({
      name: "base-reply-not-awaited",
      description: "묻지 않은 연결에 온 기준 답",
      reason: "reply_mismatch",
      changed: ["context.awaiting"],
      edit: (c) => void (c.context.awaiting = {}),
      signer: null,
    }),
    P({
      name: "base-reply-other-repository",
      description: "물은 저장소와 다른 저장소의 기준. 다른 저장소의 커밋이 물은 저장소의 기준으로 읽히지 않는다",
      reason: "reply_mismatch",
      changed: ["message.body.repository"],
      edit: (c) => void (c.message.body.repository = "example-org/example-web"),
    }),
    P({
      name: "base-reply-short-commit",
      description: "커밋이 줄인 이름(7자)이다. 기준은 40자 전부다",
      reason: "body_malformed",
      changed: ["message.body.base.commit"],
      edit: (c) => void (baseOf(c).commit = PINNED.commit.slice(0, 7)),
    }),
    P({
      name: "base-reply-without-tree",
      description: "트리가 없는 기준. 작업자는 트리로 압축본을 대조하므로 커밋만으로는 시작할 수 없다",
      reason: "body_malformed",
      changed: ["message.body.base.tree"],
      edit: (c) => void delete baseOf(c).tree,
    }),
    P({
      name: "base-reply-repository-id-zero",
      description: "저장소의 숫자 ID가 0이다. ID는 1 이상의 정수다",
      reason: "body_malformed",
      changed: ["message.body.base.repository_id"],
      edit: (c) => void (baseOf(c).repository_id = 0),
    }),
    U({
      name: "base-reply-unknown-reason",
      description: "목록 밖의 까닭(not_found). 까닭은 셋이다",
      reason: "body_malformed",
      changed: ["message.body.base.reason"],
      edit: (c) => void (baseOf(c).reason = "not_found"),
    }),
    U({
      name: "base-reply-with-error-text",
      description: "답할 수 없음에 오류의 글(detail). GitHub의 오류에는 주소나 저장소 밖의 정보가 들 수 있다",
      reason: "unknown_field",
      changed: ["message.body.base.detail"],
      edit: (c) => void (baseOf(c).detail = "HTTP 404"),
    }),
  ];
}
