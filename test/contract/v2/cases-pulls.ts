// PR 고정 묶음(src/contract/v2/pulls.ts)의 표본 사례. cases.ts의 buildCases가 앞 묶음 사례 뒤에 붙인다.
// 저장소, 번호, 커밋은 꾸며 낸 값이다. 요청 ID·nonce는 0xf0~0xff를 쓴다.
import { accept, type Expect, type V2Case, type Variant, variant } from "./case-kit.ts";
import { baseContext, type CaseContext, envelope, id, type Keys, nonceOf } from "./support.ts";

const OK: Expect & { ok: true } = { ok: true, handshake_after: null };
const ASKED = { repository: "example-org/example-app", number: 42 };
const PINNED = {
  state: "pinned",
  repository_id: 1_234_567,
  draft: false,
  base: { commit: "1a".repeat(20), tree: "2b".repeat(20) },
  head: { commit: "3c".repeat(20), tree: "4d".repeat(20) },
};

export function buildPullCases(keys: Keys): V2Case[] {
  const lookup = envelope(keys, { sender: "supervisor", recipient: "front-door", action: "pull_lookup", request_id: id(0xf0), nonce: nonceOf(0xf0) }, { ...ASKED });
  // 현관: 인사가 끝났다. 조회라 접수가 닫혀 있어도, 세대를 몰라도 받는다.
  const atFront = baseContext("front-door", { handshake: "agreed", intake_open: false });
  // 감독: 인사가 끝났고 그 묻기 하나를 보내 본문과 함께 기다린다.
  const atSupervisor: CaseContext = baseContext("supervisor", { handshake: "agreed", intake_open: true, awaiting: { [lookup.header.request_id]: { action: "pull_lookup", job: null, body: lookup.body } } });
  const replyOf = (n: number, pull: Record<string, unknown>) =>
    envelope(keys, { sender: "front-door", recipient: "supervisor", action: "pull_reply", request_id: id(n), nonce: nonceOf(n) }, { in_reply_to: lookup.header.request_id, ...ASKED, pull });
  const unavailable = (n: number, reason: string, description: string) =>
    accept(keys, `pull-reply-${reason.replaceAll("_", "-")}`, description, "supervisor", atSupervisor, replyOf(n, { state: "unavailable", reason }), OK);

  const asked = accept(keys, "pull-lookup", "감독이 PR 하나의 두 커밋을 묻는다. 칸은 저장소 이름과 번호이고, 현관의 접수가 닫혀 있어도 받는다(조회)", "front-door", atFront, lookup, OK);
  const pinned = accept(keys, "pull-reply-pinned", "현관이 물은 저장소와 번호를 되풀이하고, 열린 PR의 머리와 갈라진 커밋을 각각의 트리와 함께 답한다", "supervisor", atSupervisor, replyOf(0xf1, PINNED), OK);
  const refused = unavailable(0xf2, "repository_not_allowed", "현관의 정책이 이 저장소의 리뷰를 허용하지 않는다");
  const on = (base: V2Case) => (v: Variant) => variant(keys, base, v);
  const L = on(asked);
  const P = on(pinned);
  const U = on(refused);
  const pullOf = (c: { message: { body: Record<string, unknown> } }) => c.message.body.pull as Record<string, unknown>;
  const sideOf = (c: { message: { body: Record<string, unknown> } }, side: "base" | "head") => pullOf(c)[side] as Record<string, unknown>;
  return [
    asked,
    pinned,
    refused,
    unavailable(0xf3, "repository_not_public", "자격 없이는 읽을 수 없는 저장소다. 리뷰 역할도 자격 없이 받으므로 시작할 수 없다"),
    unavailable(0xf4, "not_configured", "현관에서 이 조회나 리뷰 정책이 꺼졌다"),
    unavailable(0xf5, "pull_not_found", "그 저장소에 그 번호의 PR이 없다"),
    unavailable(0xf6, "pull_closed", "PR이 닫혔거나 병합됐다"),
    unavailable(0xf7, "pull_from_fork", "머리가 다른 저장소에 있거나 그 저장소가 지워졌다"),
    unavailable(0xf8, "pull_changed", "현관이 두 커밋을 읽는 사이에 PR이 바뀌었다. 다시 물어도 된다"),
    unavailable(0xf9, "read_failed", "현관이 GitHub에서 읽지 못했다(오류, 한도, 규칙과 다른 응답). 원인의 글은 싣지 않고, 다시 물어도 된다"),
    L({
      name: "pull-lookup-commit-field",
      description: "묻기에 커밋 칸(commit). 부른 쪽이 고른 커밋을 확인해 주는 조회가 아니다",
      reason: "unknown_field",
      changed: ["message.body.commit"],
      edit: (c) => void (c.message.body.commit = PINNED.head.commit),
    }),
    L({
      name: "pull-lookup-token-field",
      description: "묻기에 비밀 이름의 칸(token). 현관은 자기 읽기 길만 쓴다",
      reason: "forbidden_field",
      changed: ["message.body.token"],
      edit: (c) => void (c.message.body.token = "x"),
    }),
    L({
      name: "pull-lookup-address",
      description: "저장소 이름 자리에 PR의 주소. 이름은 소유 계정과 저장소 두 마디뿐이다",
      reason: "body_malformed",
      changed: ["message.body.repository"],
      edit: (c) => void (c.message.body.repository = `https://github.com/${ASKED.repository}/pull/42`),
    }),
    L({
      name: "pull-lookup-number-zero",
      description: "PR 번호가 0이다. 번호는 1 이상의 정수다",
      reason: "body_malformed",
      changed: ["message.body.number"],
      edit: (c) => void (c.message.body.number = 0),
    }),
    L({
      name: "pull-lookup-policy-mismatch",
      description: "정책 revision이 어긋난 연결의 PR 묻기. 어느 저장소를 허용하는지가 정책이라 받지 않는다",
      reason: "policy_mismatch",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "policy_mismatch"),
      signer: null,
    }),
    L({
      name: "pull-lookup-before-handshake",
      description: "인사 전의 연결에 온 PR 묻기",
      reason: "handshake_required",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "none"),
      signer: null,
    }),
    L({
      name: "pull-lookup-from-front-door",
      description: "현관이 자기 키로 서명해 감독에게 낸 PR 묻기. 묻는 쪽은 감독뿐이다",
      reason: "wrong_direction",
      changed: ["message.header.sender", "message.header.recipient", "context.expected_recipient", "keys"],
      edit: (c) => {
        c.message.header.sender = "front-door";
        c.message.header.recipient = "supervisor";
        c.context.expected_recipient = "supervisor";
      },
    }),
    P({
      name: "pull-reply-from-supervisor",
      description: "감독이 자기 키로 서명해 현관에게 낸 PR 답. 답하는 쪽은 현관뿐이다",
      reason: "wrong_direction",
      changed: ["message.header.sender", "message.header.recipient", "context.expected_recipient", "keys"],
      edit: (c) => {
        c.message.header.sender = "supervisor";
        c.message.header.recipient = "front-door";
        c.context.expected_recipient = "front-door";
      },
    }),
    P({
      name: "pull-reply-policy-mismatch",
      description: "정책 revision이 어긋난 연결에 온 PR 답",
      reason: "policy_mismatch",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "policy_mismatch"),
      signer: null,
    }),
    P({
      name: "pull-reply-not-awaited",
      description: "묻지 않은 연결에 온 PR 답",
      reason: "reply_mismatch",
      changed: ["context.awaiting"],
      edit: (c) => void (c.context.awaiting = {}),
      signer: null,
    }),
    P({
      name: "pull-reply-other-repository",
      description: "물은 저장소와 다른 저장소의 PR",
      reason: "reply_mismatch",
      changed: ["message.body.repository"],
      edit: (c) => void (c.message.body.repository = "example-org/example-web"),
    }),
    P({
      name: "pull-reply-other-number",
      description: "물은 번호와 다른 번호의 PR. 다른 PR의 커밋이 물은 PR의 것으로 읽히지 않는다",
      reason: "reply_mismatch",
      changed: ["message.body.number"],
      edit: (c) => void (c.message.body.number = 43),
    }),
    P({
      name: "pull-reply-short-commit",
      description: "머리 커밋이 줄인 이름(7자)이다. 커밋은 40자 전부다",
      reason: "body_malformed",
      changed: ["message.body.pull.head.commit"],
      edit: (c) => void (sideOf(c, "head").commit = PINNED.head.commit.slice(0, 7)),
    }),
    P({
      name: "pull-reply-without-tree",
      description: "기준의 트리가 없다. 리뷰 역할은 두 트리로 압축본을 대조하므로 커밋만으로는 시작할 수 없다",
      reason: "body_malformed",
      changed: ["message.body.pull.base.tree"],
      edit: (c) => void delete sideOf(c, "base").tree,
    }),
    P({
      name: "pull-reply-with-title",
      description: "답에 PR의 제목(title). 남이 쓴 글을 싣는 칸은 없다",
      reason: "unknown_field",
      changed: ["message.body.pull.title"],
      edit: (c) => void (pullOf(c).title = "꾸며 낸 제목"),
    }),
    P({
      name: "pull-reply-with-branch",
      description: "머리에 브랜치 이름(ref). 브랜치 이름도 PR을 올린 쪽이 정한 글이다",
      reason: "unknown_field",
      changed: ["message.body.pull.head.ref"],
      edit: (c) => void (sideOf(c, "head").ref = "feature"),
    }),
    U({
      name: "pull-reply-unknown-reason",
      description: "목록 밖의 까닭(rate_limited). 한도도 read_failed다",
      reason: "body_malformed",
      changed: ["message.body.pull.reason"],
      edit: (c) => void (pullOf(c).reason = "rate_limited"),
    }),
    U({
      name: "pull-reply-with-error-text",
      description: "답할 수 없음에 오류의 글(detail). GitHub의 오류에는 주소나 저장소 밖의 정보가 들 수 있다",
      reason: "unknown_field",
      changed: ["message.body.pull.detail"],
      edit: (c) => void (pullOf(c).detail = "HTTP 404"),
    }),
  ];
}
