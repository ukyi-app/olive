// 관측 조회 묶음(src/contract/v2/observations.ts)의 표본 사례. cases.ts의 buildCases가 앞 묶음 사례 뒤에 붙인다.
// 서비스 이름과 경보는 꾸며 낸 값이다(실제 서비스·경보처럼 보이는 것을 넣지 않는다). 요청 ID·nonce는 0xa0~0xaf, 입력·게시 작업 ID는
// 0xb0~0xbf를 쓴다.
import { createHash } from "node:crypto";
import { OBSERVATION_SERVICE_NAME_MAX, OBSERVATION_STATUSES_MAX } from "../../../src/contract/v2/limits.ts";
import { accept, type Expect, type V2Case, type Variant, variant } from "./case-kit.ts";
import { baseContext, type CaseContext, envelope, id, type Keys, NOW, nonceOf } from "./support.ts";

const OK: Expect & { ok: true } = { ok: true, handshake_after: null };
const INPUT = id(0xb0);
const PUBLICATION_JOB = id(0xb1);
const OTHER_INPUT = id(0xb2);
const SERVICE = "example-web";
const ALERT_GROUP = createHash("sha256").update("꾸며 낸 경보 묶음").digest("hex");

export function buildObservationCases(keys: Keys): V2Case[] {
  const fromSupervisor = (n: number, body: Record<string, unknown>) =>
    envelope(keys, { sender: "supervisor", recipient: "front-door", action: "observation_lookup", request_id: id(n), nonce: nonceOf(n) }, body);
  const fromFront = (n: number, body: Record<string, unknown>) =>
    envelope(keys, { sender: "front-door", recipient: "supervisor", action: "observation_reply", request_id: id(n), nonce: nonceOf(n) }, body);
  // 현관: 인사가 끝났다. 조회라 접수가 닫혀 있어도, 세대를 몰라도 받는다.
  const atFront = (over: Partial<CaseContext> = {}) => baseContext("front-door", { handshake: "agreed", intake_open: false, ...over });
  // 감독: 인사가 끝났고 그 묻기 하나를 보내 본문과 함께 기다린다.
  const atSupervisor = (lookup: ReturnType<typeof fromSupervisor>) =>
    baseContext("supervisor", { handshake: "agreed", intake_open: true, awaiting: { [lookup.header.request_id]: { action: "observation_lookup", job: null, body: lookup.body } } });

  const lookupOf = (n: number, view: string, target: unknown) => fromSupervisor(n, { view, input_job_id: INPUT, target });
  const replyTo = (n: number, lookup: ReturnType<typeof fromSupervisor>, observation: Record<string, unknown>) => {
    const asked = lookup.body as { view: string; target: unknown };
    return fromFront(n, { in_reply_to: lookup.header.request_id, view: asked.view, target: asked.target, observation });
  };

  const serviceLookup = lookupOf(0xa0, "service", { service: SERVICE });
  const deploymentLookup = lookupOf(0xa1, "deployment", { service: SERVICE });
  const progressLookup = lookupOf(0xa2, "job_progress", { input_job_id: INPUT });
  const alertsLookup = lookupOf(0xa3, "alerts", null);
  const publicationLookup = lookupOf(0xa4, "publication", { publication_job_id: PUBLICATION_JOB });

  const lookups = [
    accept(keys, "observation-lookup-service", "감독이 오케스트레이터의 관측 도구를 위해 서비스 하나의 상태를 묻는다. 대상은 좁은 꼴의 서비스 이름이고, 현관의 접수가 닫혀 있어도 받는다(조회)", "front-door", atFront(), serviceLookup, OK),
    accept(keys, "observation-lookup-deployment", "서비스 하나의 배포 상태를 묻는다. 대상의 꼴은 서비스 보기와 같다", "front-door", atFront(), deploymentLookup, OK),
    accept(keys, "observation-lookup-job-progress", "이 조회가 돕는 입력 하나의 진행을 묻는다. 작업 진행의 대상은 null이거나 묻기의 input_job_id와 같은 입력이다", "front-door", atFront(), progressLookup, OK),
    accept(keys, "observation-lookup-alerts", "현관이 받은 최근 경보를 묻는다(대상 null). 경보의 원문은 묻지도 답하지도 않는다", "front-door", atFront(), alertsLookup, OK),
    accept(keys, "observation-lookup-publication", "게시 작업(publication_candidate의 job_id) 하나의 게시 상태를 묻는다", "front-door", atFront(), publicationLookup, OK),
  ];
  const [serviceLookupCase, , progressLookupCase] = lookups as [V2Case, V2Case, V2Case];

  const serviceReply = accept(
    keys,
    "observation-reply-service",
    "현관이 물은 보기·대상을 되풀이하고 관측 시각과 행마다의 상태(닫힌 셋)로 답한다. 행의 자유 글은 싣지 않는다",
    "supervisor",
    atSupervisor(serviceLookup),
    replyTo(0xa5, serviceLookup, { state: "observed", observed_at: NOW - 60_000, statuses: ["healthy"] }),
    OK,
  );
  const replies = [
    serviceReply,
    accept(keys, "observation-reply-deployment", "배포 상태의 답. 꼴은 서비스 보기와 같다", "supervisor", atSupervisor(deploymentLookup), replyTo(0xa6, deploymentLookup, { state: "observed", observed_at: NOW - 60_000, statuses: ["degraded", "healthy"] }), OK),
    accept(
      keys,
      "observation-reply-job-progress",
      "입력 하나의 접수 결과(queued)와 현관이 받은 마지막 진행 단계·순번. 멈춤의 이유는 stopped 단계에만 있다",
      "supervisor",
      atSupervisor(progressLookup),
      replyTo(0xa7, progressLookup, { state: "observed", inputs: [{ input_job_id: INPUT, intake: "queued", stage: "verify", seq: 3, stop_cause: null }], truncated: false }),
      OK,
    ),
    accept(
      keys,
      "observation-reply-alerts",
      "최근 경보 묶음: 식별 digest, 상태(firing·resolved), 가리킨 서비스 이름, 갱신 시각. 경보의 이름·라벨·설명은 싣지 않는다",
      "supervisor",
      atSupervisor(alertsLookup),
      replyTo(0xa8, alertsLookup, { state: "observed", alerts: [{ group_digest: ALERT_GROUP, status: "firing", services: [SERVICE], updated_at: NOW - 120_000 }], truncated: false }),
      OK,
    ),
    accept(keys, "observation-reply-publication", "게시 상태(posted)와 PR 번호. 게시하지 않음(not_posted)만 번호가 null이다", "supervisor", atSupervisor(publicationLookup), replyTo(0xa9, publicationLookup, { state: "observed", publication: "posted", pr_number: 17 }), OK),
    accept(
      keys,
      "observation-reply-refused",
      "현관이 이 대상을 답하지 않는다. 정책이 열지 않음, 등록되지 않음, 이 입력과 무관함을 가르지 않는 한 값이다. 읽기 실패는 답이 없다(모름)",
      "supervisor",
      atSupervisor(serviceLookup),
      replyTo(0xaa, serviceLookup, { state: "refused" }),
      OK,
    ),
  ];
  const fullStatuses = accept(
    keys,
    "observation-reply-statuses-at-limit",
    `상태 목록이 상한(${OBSERVATION_STATUSES_MAX}행, 후보)과 같다. 현관의 조회 템플릿이 받는 행 수 상한과 같은 값이다`,
    "supervisor",
    atSupervisor(serviceLookup),
    replyTo(0xab, serviceLookup, { state: "observed", observed_at: NOW - 60_000, statuses: Array.from({ length: OBSERVATION_STATUSES_MAX }, () => "healthy") }),
    OK,
  );

  const on = (base: V2Case) => (v: Variant) => variant(keys, base, v);
  const L = on(serviceLookupCase);
  const R = on(serviceReply);
  return [
    ...lookups,
    ...replies,
    fullStatuses,
    L({
      name: "observation-lookup-unknown-view",
      description: "목록 밖의 보기(logs). 보기는 서비스·배포·작업 진행·경보·게시 다섯뿐이다",
      reason: "body_malformed",
      changed: ["message.body.view"],
      edit: (c) => void (c.message.body.view = "logs"),
    }),
    L({
      name: "observation-lookup-query-field",
      description: "묻기에 임의 질의 칸(query). 현관의 읽기 권한을 넓히는 칸은 없다",
      reason: "unknown_field",
      changed: ["message.body.query"],
      edit: (c) => void (c.message.body.query = "up == 0"),
    }),
    L({
      name: "observation-lookup-secret-field",
      description: "묻기의 대상에 비밀 이름의 칸(token)",
      reason: "forbidden_field",
      changed: ["message.body.target.token"],
      edit: (c) => void ((c.message.body.target as Record<string, unknown>).token = "x"),
    }),
    L({
      name: "observation-lookup-service-name-too-long",
      description: `서비스 이름이 상한(${OBSERVATION_SERVICE_NAME_MAX}자, 후보) +1자`,
      reason: "body_malformed",
      changed: ["message.body.target.service"],
      edit: (c) => void ((c.message.body.target as Record<string, unknown>).service = "a".repeat(OBSERVATION_SERVICE_NAME_MAX + 1)),
    }),
    L({
      name: "observation-lookup-service-name-text",
      description: "서비스 이름 자리에 글(공백이 든 한국어). 이름은 소문자·숫자·하이픈의 좁은 꼴이다",
      reason: "body_malformed",
      changed: ["message.body.target.service"],
      edit: (c) => void ((c.message.body.target as Record<string, unknown>).service = "웹 서버 상태"),
    }),
    on(progressLookupCase)({
      name: "observation-lookup-other-input",
      description: "작업 진행의 대상이 묻기의 input_job_id와 다른 입력. 이 조회가 돕는 입력과 무관한 작업은 물을 수 없다",
      reason: "body_malformed",
      changed: ["message.body.target.input_job_id"],
      edit: (c) => void ((c.message.body.target as Record<string, unknown>).input_job_id = OTHER_INPUT),
    }),
    L({
      name: "observation-lookup-policy-mismatch",
      description: "정책 revision이 어긋난 연결의 관측 묻기. 관측 값은 뜻이 고정된 사실이 아니라 받지 않는다(D-72)",
      reason: "policy_mismatch",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "policy_mismatch"),
      signer: null,
    }),
    L({
      name: "observation-lookup-before-handshake",
      description: "인사 전의 연결에 온 관측 묻기",
      reason: "handshake_required",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "none"),
      signer: null,
    }),
    L({
      name: "observation-lookup-from-front-door",
      description: "현관이 자기 키로 서명해 감독에게 낸 관측 묻기. 묻는 쪽은 감독뿐이다",
      reason: "wrong_direction",
      changed: ["message.header.sender", "message.header.recipient", "context.expected_recipient", "keys"],
      edit: (c) => {
        c.message.header.sender = "front-door";
        c.message.header.recipient = "supervisor";
        c.context.expected_recipient = "supervisor";
      },
    }),
    R({
      name: "observation-reply-from-supervisor",
      description: "감독이 자기 키로 서명해 현관에게 낸 관측 답. 답하는 쪽은 현관뿐이다",
      reason: "wrong_direction",
      changed: ["message.header.sender", "message.header.recipient", "context.expected_recipient", "keys"],
      edit: (c) => {
        c.message.header.sender = "supervisor";
        c.message.header.recipient = "front-door";
        c.context.expected_recipient = "front-door";
      },
    }),
    R({
      name: "observation-reply-policy-mismatch",
      description: "정책 revision이 어긋난 연결에 온 관측 답",
      reason: "policy_mismatch",
      changed: ["context.handshake"],
      edit: (c) => void (c.context.handshake = "policy_mismatch"),
      signer: null,
    }),
    R({
      name: "observation-reply-not-awaited",
      description: "묻지 않은 연결에 온 관측 답. 감독의 관측 도구가 아직 없는 동안 온 답도 이것이다",
      reason: "reply_mismatch",
      changed: ["context.awaiting"],
      edit: (c) => void (c.context.awaiting = {}),
      signer: null,
    }),
    R({
      name: "observation-reply-other-target",
      description: "물은 서비스와 다른 서비스를 되풀이한 답. 물은 대상과 다른 답은 그 묻기의 답이 아니다",
      reason: "reply_mismatch",
      changed: ["message.body.target.service"],
      edit: (c) => void ((c.message.body.target as Record<string, unknown>).service = "example-db"),
    }),
    R({
      name: "observation-reply-other-view",
      description: "서비스 보기를 물었는데 배포 보기로 답함(대상·관측의 꼴은 같다)",
      reason: "reply_mismatch",
      changed: ["message.body.view"],
      edit: (c) => void (c.message.body.view = "deployment"),
    }),
    R({
      name: "observation-reply-free-text",
      description: "관측 답에 자유 글 칸(summary). 답은 모델의 맥락에 들어가므로 닫힌 값만 싣는다",
      reason: "unknown_field",
      changed: ["message.body.observation.summary"],
      edit: (c) => void ((c.message.body.observation as Record<string, unknown>).summary = "웹 서버가 정상이에요"),
    }),
    R({
      name: "observation-reply-unknown-status",
      description: "상태 목록 밖의 값(down). 상태는 healthy·degraded·unknown 셋이다",
      reason: "body_malformed",
      changed: ["message.body.observation.statuses[0]"],
      edit: (c) => void ((c.message.body.observation as { statuses: string[] }).statuses[0] = "down"),
    }),
    on(fullStatuses)({
      name: "observation-reply-statuses-over-limit",
      description: `상태 목록이 상한 +1(${OBSERVATION_STATUSES_MAX + 1}행)`,
      reason: "body_malformed",
      changed: [`message.body.observation.statuses[${OBSERVATION_STATUSES_MAX}]`],
      edit: (c) => void (c.message.body.observation as { statuses: string[] }).statuses.push("healthy"),
    }),
    on(replies[5]!)({
      name: "observation-reply-refused-with-reason",
      description: "답하지 않음에 사유 칸(not_registered). 정책이 열지 않음과 등록되지 않음을 가르면 현관 정책의 모양이 샌다",
      reason: "unknown_field",
      changed: ["message.body.observation.reason"],
      edit: (c) => void ((c.message.body.observation as Record<string, unknown>).reason = "not_registered"),
    }),
    on(replies[4]!)({
      name: "observation-reply-posted-without-number",
      description: "게시됨인데 PR 번호가 null. 번호가 없는 것은 게시하지 않음뿐이다",
      reason: "body_malformed",
      changed: ["message.body.observation.pr_number"],
      edit: (c) => void ((c.message.body.observation as Record<string, unknown>).pr_number = null),
    }),
  ];
}
