// 관측 조회 묶음(observations.ts)이 주장하는 보장: 보기 다섯의 닫힌 묻기와 답, 감독이 낸 답·현관이 낸 묻기 거절, 물은 보기·대상의
// 되풀이 대조, 자유 글 칸 없음, 목록·이름 상한과 가장 큰 답이 봉투 틀에 드는 것, 정책이 어긋난 연결에서 받지 않음.
import { expect, test } from "bun:test";
import { canonicalJson } from "../../../src/contract/v1/index.ts";
import { type Envelope, SealError } from "../../../src/contract/v2/contract.ts";
import {
  FORBIDDEN_FIELD_NAMES,
  FRONTDOOR_CONTRACT,
  limits,
  OBSERVATION_FIELD_NAMES,
  OBSERVATION_VIEWS,
  OBSERVED_PUBLICATION_STATES,
  OBSERVED_STAGES,
  OBSERVED_STOP_CAUSES,
  PROGRESS_STAGES,
  PROGRESS_STOP_CAUSES,
  PUBLICATION_STATES,
  SERVICE_NAME,
  SUPERVISOR_FORBIDDEN_FIELD_NAMES,
} from "../../../src/contract/v2/index.ts";
import { baseContext, type CaseContext, contextOf, envelope, freshKeys, id, ISSUED, NOW, nonceOf, trustedRaw } from "./support.ts";

const keys = freshKeys();
type Receiver = "supervisor" | "front-door";

function at(message: unknown, receiver: Receiver, over: Partial<CaseContext> = {}) {
  return FRONTDOOR_CONTRACT.verify(message, contextOf(trustedRaw(keys, receiver), baseContext(receiver, { handshake: "agreed", intake_open: true, ...over })));
}

let n = 0xd00;
const fromSupervisor = (action: string, body: unknown) => envelope(keys, { sender: "supervisor", recipient: "front-door", action, request_id: id(++n), nonce: nonceOf(n) }, body);
const fromFront = (action: string, body: unknown) => envelope(keys, { sender: "front-door", recipient: "supervisor", action, request_id: id(++n), nonce: nonceOf(n) }, body);
const awaitingLookup = (lookup: Envelope) => ({ [lookup.header.request_id]: { action: "observation_lookup", job: null, body: lookup.body } });

const INPUT = id(0xe0);
const encode = (text: string) => new TextEncoder().encode(text);
const malformed = { ok: false, reason: "body_malformed" } as const;
const unknownField = { ok: false, reason: "unknown_field" } as const;

const TARGETS: Record<string, unknown> = {
  service: { service: "example-web" },
  deployment: { service: "example-web" },
  job_progress: { input_job_id: INPUT },
  alerts: null,
  publication: { publication_job_id: id(0xe1) },
};
const OBSERVED: Record<string, Record<string, unknown>> = {
  service: { state: "observed", observed_at: NOW, statuses: ["healthy", "unknown"] },
  deployment: { state: "observed", observed_at: NOW, statuses: [] },
  job_progress: { state: "observed", inputs: [{ input_job_id: INPUT, intake: "unconfirmed", stage: null, seq: null, stop_cause: null }], truncated: false },
  alerts: { state: "observed", alerts: [{ group_digest: "a".repeat(64), status: "resolved", services: ["example-web", "example-db"], updated_at: NOW }], truncated: true },
  publication: { state: "observed", publication: "not_posted", pr_number: null },
};

// 감독이 묻고 현관이 답하는 한 번의 왕복. 두 봉투 모두 실제 검증기를 지난다.
async function exchange(view: string, target: unknown, observation: unknown, over: Record<string, unknown> = {}) {
  const lookup = fromSupervisor("observation_lookup", { view, input_job_id: INPUT, target });
  const asked = await at(lookup, "front-door");
  expect(asked.ok, `${view} 묻기`).toBe(true);
  const reply = fromFront("observation_reply", { in_reply_to: lookup.header.request_id, view, target, observation, ...over });
  return { lookup, reply, got: await at(reply, "supervisor", { awaiting: awaitingLookup(lookup) }) };
}

test("보기 다섯: 감독이 묻고 현관이 물은 보기·대상을 되풀이해 답하면 받는다. 답하지 않음(refused)은 어느 보기에서나 한 값이다", async () => {
  expect([...OBSERVATION_VIEWS]).toEqual(["service", "deployment", "job_progress", "alerts", "publication"]);
  for (const view of OBSERVATION_VIEWS) {
    expect((await exchange(view, TARGETS[view], OBSERVED[view])).got.ok, view).toBe(true);
    expect((await exchange(view, TARGETS[view], { state: "refused" })).got.ok, `${view} refused`).toBe(true);
  }
  // 작업 진행·경보의 대상은 null(최근 것)도 묻기의 입력 하나로 좁힌 것도 된다.
  expect((await exchange("job_progress", null, { state: "observed", inputs: [], truncated: false })).got.ok).toBe(true);
  expect((await exchange("alerts", { input_job_id: INPUT }, { state: "observed", alerts: [], truncated: false })).got.ok).toBe(true);
  for (const publication of ["posted", "closed", "merged"]) {
    expect((await exchange("publication", TARGETS.publication, { state: "observed", publication, pr_number: 9 })).got.ok, publication).toBe(true);
  }
  const stopped = { input_job_id: INPUT, intake: "queued", stage: "stopped", seq: 5, stop_cause: PROGRESS_STOP_CAUSES[0] };
  expect((await exchange("job_progress", TARGETS.job_progress, { state: "observed", inputs: [stopped], truncated: false })).got.ok).toBe(true);
});

test("다시 둔 목록: 진행 단계·멈춤 이유는 출력 묶음의 것, 게시 상태는 이벤트 묶음의 셋과 병합 관측(merged)이다", () => {
  expect([...OBSERVED_STAGES]).toEqual([...PROGRESS_STAGES]);
  expect([...OBSERVED_STOP_CAUSES]).toEqual([...PROGRESS_STOP_CAUSES]);
  expect([...OBSERVED_PUBLICATION_STATES]).toEqual([...PUBLICATION_STATES, "merged"]);
});

test("묻기의 꼴: 목록 밖 보기, 보기에 맞지 않는 대상, 다른 입력을 가리키는 대상, 모르는 칸은 받지 않는다", async () => {
  const ask = (body: Record<string, unknown>) => at(fromSupervisor("observation_lookup", { view: "service", input_job_id: INPUT, target: TARGETS.service, ...body }), "front-door");
  for (const view of ["logs", "metrics", "kubectl", "SERVICE", "", null]) expect(await ask({ view }), String(view)).toEqual(malformed);
  expect(await ask({ input_job_id: INPUT.toUpperCase() })).toEqual(malformed);
  expect(await ask({ target: null })).toEqual(malformed);
  expect(await ask({ target: { publication_job_id: id(1) } })).toEqual(unknownField);
  expect(await ask({ view: "publication", target: { service: "example-web" } })).toEqual(unknownField);
  expect(await ask({ view: "job_progress", target: { input_job_id: id(0xe9) } })).toEqual(malformed);
  expect(await ask({ view: "alerts", target: { service: "example-web" } })).toEqual(unknownField);
  expect(await ask({ query: "up == 0" })).toEqual(unknownField);
  expect(await ask({ target: { service: "example-web", url: "http://example.invalid" } })).toEqual(unknownField);
  expect(await ask({ target: { service: "example-web", token: "x" } })).toEqual({ ok: false, reason: "forbidden_field" });
  for (const service of ["", "-web", "web-", "Web", "웹", "web server", "web.example", "a".repeat(limits.OBSERVATION_SERVICE_NAME_MAX + 1)]) {
    expect(await ask({ target: { service } }), service).toEqual(malformed);
  }
  expect((await ask({ target: { service: "a".repeat(limits.OBSERVATION_SERVICE_NAME_MAX) } })).ok).toBe(true);
  expect(SERVICE_NAME.test("a")).toBe(true);
});

test("방향: 현관이 낸 묻기와 감독이 낸 답은 wrong_direction이고 만들 수도 없다", async () => {
  const lookupBody = { view: "service", input_job_id: INPUT, target: TARGETS.service };
  const lookup = fromSupervisor("observation_lookup", lookupBody);
  const replyBody = { in_reply_to: lookup.header.request_id, view: "service", target: TARGETS.service, observation: OBSERVED.service };
  expect(await at(fromFront("observation_lookup", lookupBody), "supervisor")).toEqual({ ok: false, reason: "wrong_direction" });
  expect(await at(fromSupervisor("observation_reply", replyBody), "front-door", { awaiting: awaitingLookup(lookup) })).toEqual({ ok: false, reason: "wrong_direction" });
  const sealReason = (sender: Receiver, action: string, body: unknown) => {
    const recipient = sender === "supervisor" ? "front-door" : "supervisor";
    try {
      FRONTDOOR_CONTRACT.seal({ sender, recipient, action, request_id: id(0xef0), issued_at: ISSUED, nonce: nonceOf(0xef0), body }, keys[sender].privateKey);
      return "sealed";
    } catch (error) {
      return error instanceof SealError ? error.reason : String(error);
    }
  };
  expect(sealReason("front-door", "observation_lookup", lookupBody)).toBe("wrong_direction");
  expect(sealReason("supervisor", "observation_reply", replyBody)).toBe("wrong_direction");
  expect(sealReason("supervisor", "observation_lookup", lookupBody)).toBe("sealed");
  expect(sealReason("front-door", "observation_reply", replyBody)).toBe("sealed");
  expect(sealReason("supervisor", "observation_lookup", { ...lookupBody, view: "logs" })).toBe("body_malformed");
});

test("되풀이 대조: 다른 보기·대상을 되풀이한 답, 본문을 보관하지 않은 기다림, 다른 동작을 기다리는 자리에 온 답은 reply_mismatch다", async () => {
  const mismatch = { ok: false, reason: "reply_mismatch" } as const;
  const lookup = fromSupervisor("observation_lookup", { view: "service", input_job_id: INPUT, target: TARGETS.service });
  const answer = (body: Record<string, unknown>, awaiting: CaseContext["awaiting"] = awaitingLookup(lookup)) =>
    at(fromFront("observation_reply", { in_reply_to: lookup.header.request_id, view: "service", target: TARGETS.service, observation: OBSERVED.service, ...body }), "supervisor", { awaiting });
  expect((await answer({})).ok).toBe(true);
  expect(await answer({ target: { service: "example-db" } })).toEqual(mismatch);
  expect(await answer({ view: "deployment" })).toEqual(mismatch);
  expect(await answer({ target: { service: "example-db" }, observation: { state: "refused" } })).toEqual(mismatch);
  expect(await answer({}, {})).toEqual(mismatch);
  expect(await answer({}, { [lookup.header.request_id]: { action: "observation_lookup", job: null } })).toEqual(mismatch);
  expect(await answer({}, { [lookup.header.request_id]: { action: "stop_record_lookup", job: null, body: lookup.body } })).toEqual(mismatch);
  // 작업 진행: 물은 입력과 다른 입력을 되풀이하면 대조 실패, 좁힌 답에 다른 입력이 실리면 꼴이 틀린 답이다.
  const progress = fromSupervisor("observation_lookup", { view: "job_progress", input_job_id: INPUT, target: { input_job_id: INPUT } });
  const progressAnswer = (target: unknown, inputs: unknown[]) =>
    at(fromFront("observation_reply", { in_reply_to: progress.header.request_id, view: "job_progress", target, observation: { state: "observed", inputs, truncated: false } }), "supervisor", {
      awaiting: awaitingLookup(progress),
    });
  const entry = (input_job_id: string) => ({ input_job_id, intake: "queued", stage: null, seq: null, stop_cause: null });
  expect((await progressAnswer({ input_job_id: INPUT }, [entry(INPUT)])).ok).toBe(true);
  expect(await progressAnswer({ input_job_id: id(0xe9) }, [entry(id(0xe9))])).toEqual(mismatch);
  expect(await progressAnswer(null, [entry(INPUT)])).toEqual(mismatch);
  expect(await progressAnswer({ input_job_id: INPUT }, [entry(id(0xe9))])).toEqual(malformed);
  expect(await progressAnswer({ input_job_id: INPUT }, [entry(INPUT), entry(INPUT)])).toEqual(malformed);
});

test("자유 글 없음: 답의 어느 객체에도 글 칸이 오면 unknown_field이고, 닫힌 목록 밖의 값과 엇갈린 칸은 body_malformed다", async () => {
  const normalize = (name: string) => name.toLowerCase().replace(/[-_\s]/g, "");
  const forbidden = new Set([...FORBIDDEN_FIELD_NAMES, ...SUPERVISOR_FORBIDDEN_FIELD_NAMES].map(normalize));
  for (const name of OBSERVATION_FIELD_NAMES) expect(forbidden.has(normalize(name)), name).toBe(false);

  const reply = async (view: string, observation: unknown) => (await exchange(view, TARGETS[view], observation)).got;
  for (const text of ["text", "summary", "message", "note", "labels", "description", "name"]) {
    expect(await reply("service", { ...OBSERVED.service, [text]: "꾸며 낸 글" }), text).toEqual(unknownField);
    const progress = OBSERVED.job_progress as { inputs: Record<string, unknown>[] };
    expect(await reply("job_progress", { ...progress, inputs: [{ ...progress.inputs[0], [text]: "꾸며 낸 글" }] }), text).toEqual(unknownField);
    const alerts = OBSERVED.alerts as { alerts: Record<string, unknown>[] };
    expect(await reply("alerts", { ...alerts, alerts: [{ ...alerts.alerts[0], [text]: "꾸며 낸 글" }] }), text).toEqual(unknownField);
    expect(await reply("publication", { ...OBSERVED.publication, [text]: "꾸며 낸 글" }), text).toEqual(unknownField);
    expect(await reply("service", { state: "refused", [text]: "꾸며 낸 글" }), text).toEqual(unknownField);
  }
  // 상태 목록 밖의 값, 한 보기의 꼴로 다른 보기에 답함, 읽기 실패를 따로 나눈 상태.
  expect(await reply("service", { ...OBSERVED.service, statuses: ["상태: healthy"] })).toEqual(malformed);
  expect(await reply("service", OBSERVED.publication)).toEqual(unknownField);
  for (const state of ["unknown", "failed", "unavailable", "unobservable"]) expect(await reply("service", { state }), state).toEqual(malformed);
  // 진행 단계·순번·멈춤 이유의 짝, 게시 번호의 짝.
  const progressWith = (over: Record<string, unknown>) => ({ ...OBSERVED.job_progress, inputs: [{ input_job_id: INPUT, intake: "queued", stage: "verify", seq: 1, stop_cause: null, ...over }] });
  expect(await reply("job_progress", progressWith({}))).toMatchObject({ ok: true });
  expect(await reply("job_progress", progressWith({ seq: null }))).toEqual(malformed);
  expect(await reply("job_progress", progressWith({ stage: null }))).toEqual(malformed);
  expect(await reply("job_progress", progressWith({ stop_cause: "deadline" }))).toEqual(malformed);
  expect(await reply("job_progress", progressWith({ stage: "stopped" }))).toEqual(malformed);
  expect(await reply("job_progress", progressWith({ intake: "cancelled" }))).toEqual(malformed);
  expect(await reply("publication", { state: "observed", publication: "posted", pr_number: null })).toEqual(malformed);
  expect(await reply("publication", { state: "observed", publication: "not_posted", pr_number: 3 })).toEqual(malformed);
  expect(await reply("publication", { state: "observed", publication: "approved", pr_number: 3 })).toEqual(malformed);
  expect(await reply("alerts", { ...OBSERVED.alerts, alerts: [{ group_digest: "a".repeat(64), status: "firing", services: [], updated_at: NOW }] })).toEqual(malformed);
});

// 목록과 이름이 모두 상한을 꽉 채운 답. 보기마다 가장 큰 답이다: truncated는 true보다 한 바이트 긴 false다.
const longName = (i: number) => `${"s".repeat(limits.OBSERVATION_SERVICE_NAME_MAX - 3)}${String(i).padStart(3, "0")}`;
function biggest(view: string): Record<string, unknown> {
  switch (view) {
    case "service":
    case "deployment":
      return { state: "observed", observed_at: NOW, statuses: Array.from({ length: limits.OBSERVATION_STATUSES_MAX }, () => "degraded") };
    case "job_progress":
      return {
        state: "observed",
        inputs: Array.from({ length: limits.OBSERVATION_INPUTS_MAX }, (_, i) => ({ input_job_id: id(0xe100 + i), intake: "unconfirmed", stage: "stopped", seq: Number.MAX_SAFE_INTEGER, stop_cause: "verification_failed" })),
        truncated: false,
      };
    case "alerts":
      return {
        state: "observed",
        alerts: Array.from({ length: limits.OBSERVATION_ALERTS_MAX }, (_, i) => ({
          group_digest: String(i % 10).repeat(64),
          status: "resolved",
          services: Array.from({ length: limits.OBSERVATION_ALERT_SERVICES_MAX }, (_, j) => longName(i * limits.OBSERVATION_ALERT_SERVICES_MAX + j)),
          updated_at: Number.MAX_SAFE_INTEGER,
        })),
        truncated: false,
      };
    default:
      return { state: "observed", publication: "not_posted", pr_number: null };
  }
}
// 대상도 가장 큰 꼴이다. 경보는 null보다 긴 { input_job_id }(좁혀도 묶음 수는 그대로 16개), 작업 진행은 null이어야 입력을 16개까지 싣는다.
const BIGGEST_TARGET: Record<string, unknown> = {
  ...TARGETS,
  service: { service: longName(0) },
  deployment: { service: longName(0) },
  job_progress: null,
  alerts: { input_job_id: INPUT },
};

test("상한: 보기마다 가장 큰 답의 봉투가 봉투 하나의 틀(64KiB) 안에 들고, 상한 +1은 body_malformed다", async () => {
  // 상한 값(후보). 바꾸면 받는 쪽 경계가 바뀐다.
  expect([limits.OBSERVATION_SERVICE_NAME_MAX, limits.OBSERVATION_STATUSES_MAX, limits.OBSERVATION_ALERTS_MAX, limits.OBSERVATION_ALERT_SERVICES_MAX, limits.OBSERVATION_INPUTS_MAX]).toEqual([63, 200, 16, 16, 16]);
  expect(limits.MAX_MESSAGE_BYTES).toBe(64 * 1024);
  const sizes: Record<string, number> = {};
  for (const view of OBSERVATION_VIEWS) {
    const { reply, got } = await exchange(view, BIGGEST_TARGET[view], biggest(view));
    expect(got.ok, view).toBe(true);
    // 선로의 바이트는 바이트 틀이 정한다. 정규 직렬화와 일반 직렬화 중 큰 쪽으로 잰다.
    sizes[view] = Math.max(encode(canonicalJson(reply as never)).length, encode(JSON.stringify(reply)).length);
    expect(sizes[view], view).toBeLessThanOrEqual(limits.MAX_MESSAGE_BYTES);
  }
  // 가장 큰 것은 경보 보기다(19,903바이트, v2.md "관측 조회"의 상한). 머리·서명·ID의 길이가 고정이라 값이 흔들리지 않는다.
  expect(Math.max(...Object.values(sizes))).toBe(sizes.alerts!);
  expect(sizes.alerts).toBe(19_903);

  const over = async (view: string, edit: (o: Record<string, unknown>) => void) => {
    const observation = structuredClone(biggest(view));
    edit(observation);
    return (await exchange(view, BIGGEST_TARGET[view], observation)).got;
  };
  expect(await over("service", (o) => (o.statuses as string[]).push("healthy"))).toEqual(malformed);
  expect(await over("job_progress", (o) => (o.inputs as unknown[]).push((o.inputs as unknown[])[0]))).toEqual(malformed);
  expect(await over("alerts", (o) => (o.alerts as unknown[]).push((o.alerts as unknown[])[0]))).toEqual(malformed);
  expect(await over("alerts", (o) => ((o.alerts as { services: string[] }[])[0]!.services.push("extra")))).toEqual(malformed);
  expect(await over("alerts", (o) => ((o.alerts as { services: string[] }[])[0]!.services[0] = `${longName(0)}x`))).toEqual(malformed);
});

test("연결: 정책이 어긋난 연결에서는 묻기도 답도 받지 않고, 접수가 닫혀도 받으며, 인사 전에는 받지 않는다", async () => {
  const lookup = fromSupervisor("observation_lookup", { view: "alerts", input_job_id: INPUT, target: null });
  const reply = fromFront("observation_reply", { in_reply_to: lookup.header.request_id, view: "alerts", target: null, observation: { state: "refused" } });
  expect(await at(lookup, "front-door", { handshake: "policy_mismatch" })).toEqual({ ok: false, reason: "policy_mismatch" });
  expect(await at(reply, "supervisor", { handshake: "policy_mismatch", awaiting: awaitingLookup(lookup) })).toEqual({ ok: false, reason: "policy_mismatch" });
  expect(await at(lookup, "front-door", { handshake: "none" })).toEqual({ ok: false, reason: "handshake_required" });
  expect((await at(lookup, "front-door", { intake_open: false })).ok).toBe(true);
  expect((await at(reply, "supervisor", { intake_open: false, awaiting: awaitingLookup(lookup) })).ok).toBe(true);
  expect(FRONTDOOR_CONTRACT.actions.observation_lookup?.generations).toBeUndefined();
  expect(FRONTDOOR_CONTRACT.actions.observation_reply?.generations).toBeUndefined();
});
