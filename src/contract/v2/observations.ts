// 관측 조회 묶음: 감독이 오케스트레이터의 관측 도구(read_observation)를 위해 현관에 닫힌 보기(OBSERVATION_VIEWS) 가운데 하나를 묻고, 현관이
// 자기 읽기 권한으로 모델 없이 답한다(관리자 결정 D-203). 선로 형식과 검증뿐이고, 무엇을 읽어 어떻게 답할지는 현관 처리기의 일이다.
// 답은 모델의 맥락에 들어가므로 자유 글 칸이 없다: 닫힌 목록의 값, 시각, 개수, 좁은 꼴의 이름과 식별자만 싣는다. 표는 v2.md "관측 조회".
import type { Awaited, Bundle, ExchangeSpec } from "./actions.ts";
import { OBSERVATION_ALERT_SERVICES_MAX, OBSERVATION_ALERTS_MAX, OBSERVATION_INPUTS_MAX, OBSERVATION_SERVICE_NAME_MAX, OBSERVATION_STATUSES_MAX } from "./limits.ts";
import { int, isPlainObject, literal, object, oneOf, type Parser, pattern, SchemaError, sha256, time, uuid } from "./schema.ts";

// 보기(닫힌 목록). 목록 밖의 보기는 body_malformed다. 임의의 질의·URL·명령을 싣는 보기는 없다.
export const OBSERVATION_VIEWS = ["service", "deployment", "job_progress", "alerts", "publication"] as const;
export type ObservationView = (typeof OBSERVATION_VIEWS)[number];

// 서비스 이름: 현관 정책이 서비스를 가리키는 이름(소문자·숫자·하이픈, Kubernetes 이름 한 칸의 꼴). 공백·문장이 이 꼴이 될 수 없어
// 묻기와 답에 글이 실리지 않는다.
export const SERVICE_NAME = new RegExp(`^[a-z0-9](?:[a-z0-9-]{0,${OBSERVATION_SERVICE_NAME_MAX - 2}}[a-z0-9])?$`);
const serviceName = pattern(SERVICE_NAME);

// 서비스·배포 보기의 상태: 현관의 조회 결과 행이 가질 수 있는 상태 셋.
export const OBSERVED_STATUSES = ["healthy", "degraded", "unknown"] as const;
// 입력의 접수 결과. queued·refused는 input_submit의 확정 결과이고, unconfirmed는 현관이 아직 확정 결과를 받지 못한 것(대기·모름·무응답).
export const OBSERVED_INTAKES = ["queued", "refused", "unconfirmed"] as const;
// 경보 묶음의 상태: 현관이 받는 경보 알림의 두 상태.
export const OBSERVED_ALERT_STATUSES = ["firing", "resolved"] as const;
// 게시의 상태: 현관이 알리는 게시 사실(publication_changed)의 셋과 병합 관측(merge_observed)의 merged.
export const OBSERVED_PUBLICATION_STATES = ["posted", "not_posted", "closed", "merged"] as const;
// 진행 단계와 멈춤의 이유: 현관이 받은 progress_update의 값 그대로다. 묶음 파일끼리 import하지 않으므로 다시 두고, 출력 묶음의
// PROGRESS_STAGES·PROGRESS_STOP_CAUSES, 이벤트 묶음의 PUBLICATION_STATES와 같은지는 시험(observations.test.ts)이 본다.
export const OBSERVED_STAGES = ["cause", "patch", "verify", "pull_request", "done", "stopped"] as const;
export const OBSERVED_STOP_CAUSES = [
  "deadline",
  "budget_exhausted",
  "cancelled",
  "input_expired",
  "launch_refused",
  "worker_failed",
  "result_rejected",
  "verification_failed",
  "executor_lost",
] as const;

// 보기마다의 대상. 서비스·배포는 서비스 이름, 게시는 게시 작업(publication_candidate의 job_id), 작업 진행·경보는 null(이 현관의 최근 것)
// 또는 묻기의 input_job_id 하나로 좁힌다. 이 조회가 돕는 입력과 무관한 작업을 가리킬 수 없게 다른 입력 ID는 받지 않는다.
// null 대상은 입력에 묶이지 않는다: 최근 것을 어디까지 싣는지(같은 대화, 관리자 범위 등)는 현관 처리기가 정한다.
export type ObservationTarget = { service: string } | { publication_job_id: string } | { input_job_id: string } | null;

export interface ObservationLookup {
  view: ObservationView;
  // 이 조회가 돕는 입력(input_submit의 job_id). 현관은 이것으로 이 요청과 무관한 대상을 거절한다.
  input_job_id: string;
  target: ObservationTarget;
}

export type ServiceObservation = { state: "observed"; observed_at: number; statuses: (typeof OBSERVED_STATUSES)[number][] };
export interface InputProgress {
  input_job_id: string;
  intake: (typeof OBSERVED_INTAKES)[number];
  // 현관이 받은 마지막 진행(progress_update). 없으면 셋 모두 null이고, stop_cause는 stage가 stopped일 때만 있다.
  stage: (typeof OBSERVED_STAGES)[number] | null;
  seq: number | null;
  stop_cause: (typeof OBSERVED_STOP_CAUSES)[number] | null;
}
export type JobProgressObservation = { state: "observed"; inputs: InputProgress[]; truncated: boolean };
export interface AlertGroup {
  // 경보 묶음의 식별자(현관이 경보 묶음 키에서 만든 SHA-256). 경보의 이름·라벨·설명 같은 원문은 싣지 않는다.
  group_digest: string;
  status: (typeof OBSERVED_ALERT_STATUSES)[number];
  services: string[];
  updated_at: number;
}
export type AlertsObservation = { state: "observed"; alerts: AlertGroup[]; truncated: boolean };
export type PublicationObservation = { state: "observed"; publication: (typeof OBSERVED_PUBLICATION_STATES)[number]; pr_number: number | null };
// refused: 현관이 이 대상을 답하지 않는다. 정책이 열지 않음, 등록되지 않음, 이 입력과 무관함을 가르지 않는다(가르면 현관 정책과
// 목록의 모양이 샌다). 읽기 실패의 답은 없다: 현관이 읽지 못하면 답하지 않고, 감독은 그것을 모름으로 받는다.
export type Observation = ServiceObservation | JobProgressObservation | AlertsObservation | PublicationObservation | { state: "refused" };

export interface ObservationReply {
  in_reply_to: string;
  view: ObservationView;
  target: ObservationTarget;
  observation: Observation;
}

// 길이가 정해진 배열. 항목은 모두 같은 해석기를 지난다.
function listOf<T>(item: Parser<T>, min: number, max: number): Parser<T[]> {
  return (value, path) => {
    if (!Array.isArray(value) || value.length < min || value.length > max) throw new SchemaError("malformed", path);
    return value.map((entry, i) => item(entry, `${path}[${i}]`));
  };
}

const bool: Parser<boolean> = (value, path) => {
  if (typeof value !== "boolean") throw new SchemaError("malformed", path);
  return value;
};
const nullOr =
  <T>(inner: Parser<T>): Parser<T | null> =>
  (value, path) =>
    value === null ? null : inner(value, path);

const parseView = oneOf(OBSERVATION_VIEWS);
const parseServiceTarget = object({ service: serviceName });
const parsePublicationTarget = object({ publication_job_id: uuid });
const parseInputTarget = object({ input_job_id: uuid });

// 보기에 맞는 대상의 꼴. 작업 진행·경보의 대상은 null이거나 묻기의 input_job_id와 같은 입력 하나다.
function parseTarget(view: ObservationView, value: unknown, inputJobId: string, path: string): ObservationTarget {
  switch (view) {
    case "service":
    case "deployment":
      return parseServiceTarget(value, path);
    case "publication":
      return parsePublicationTarget(value, path);
    case "job_progress":
    case "alerts": {
      if (value === null) return null;
      const target = parseInputTarget(value, path);
      if (target.input_job_id !== inputJobId) throw new SchemaError("malformed", `${path}.input_job_id`);
      return target;
    }
  }
}

const parseLookupShape = object({ view: parseView, input_job_id: uuid, target: (value: unknown) => value });

function parseLookup(body: unknown, path: string): ObservationLookup {
  const shape = parseLookupShape(body, path);
  return { ...shape, target: parseTarget(shape.view, shape.target, shape.input_job_id, `${path}.target`) };
}

const parseServiceObservation = object({
  state: literal("observed"),
  observed_at: time,
  statuses: listOf(oneOf(OBSERVED_STATUSES), 0, OBSERVATION_STATUSES_MAX),
});

const parseInputProgressShape = object({
  input_job_id: uuid,
  intake: oneOf(OBSERVED_INTAKES),
  stage: nullOr(oneOf(OBSERVED_STAGES)),
  seq: nullOr(int(0)),
  stop_cause: nullOr(oneOf(OBSERVED_STOP_CAUSES)),
});
// 진행이 없으면 단계·순번이 함께 없고, 멈춤의 이유는 stopped 단계에만 있다(progress_update의 규칙과 같다).
const parseInputProgress: Parser<InputProgress> = (value, path) => {
  const entry = parseInputProgressShape(value, path);
  if ((entry.stage === null) !== (entry.seq === null)) throw new SchemaError("malformed", `${path}.seq`);
  if ((entry.stage === "stopped") !== (entry.stop_cause !== null)) throw new SchemaError("malformed", `${path}.stop_cause`);
  return entry;
};
const parseJobProgressObservation = object({
  state: literal("observed"),
  inputs: listOf(parseInputProgress, 0, OBSERVATION_INPUTS_MAX),
  truncated: bool,
});

const parseAlertGroup = object({
  group_digest: sha256,
  status: oneOf(OBSERVED_ALERT_STATUSES),
  services: listOf(serviceName, 1, OBSERVATION_ALERT_SERVICES_MAX),
  updated_at: time,
});
const parseAlertsObservation = object({
  state: literal("observed"),
  alerts: listOf(parseAlertGroup, 0, OBSERVATION_ALERTS_MAX),
  truncated: bool,
});

// 게시됨·닫힘·병합됨은 PR이 있었던 상태라 번호가 있고, 게시하지 않음은 번호가 없다(publication_candidate의 확정 결과와 같은 규칙).
const parsePublicationObservation: Parser<PublicationObservation> = (value, path) => {
  const parsed = object({ state: literal("observed"), publication: oneOf(OBSERVED_PUBLICATION_STATES), pr_number: nullOr(int(1)) })(value, path);
  if ((parsed.publication === "not_posted") !== (parsed.pr_number === null)) throw new SchemaError("malformed", `${path}.pr_number`);
  return parsed;
};

const OBSERVED_BY_VIEW: Record<ObservationView, Parser<Observation>> = {
  service: parseServiceObservation,
  deployment: parseServiceObservation,
  job_progress: parseJobProgressObservation,
  alerts: parseAlertsObservation,
  publication: parsePublicationObservation,
};
const parseRefused = object({ state: literal("refused") });

function parseObservation(view: ObservationView, value: unknown, path: string): Observation {
  if (!isPlainObject(value)) throw new SchemaError("malformed", path);
  if (value.state === "refused") return parseRefused(value, path);
  if (value.state === "observed") return OBSERVED_BY_VIEW[view](value, path);
  throw new SchemaError("malformed", `${path}.state`);
}

const parseReplyShape = object({ in_reply_to: uuid, view: parseView, target: (value: unknown) => value, observation: (value: unknown) => value });

// 답의 대상 꼴은 묻기와 같다. 작업 진행·경보의 대상이 가리키는 입력은 답 본문에 input_job_id가 없으므로 꼴만 보고, 물은 값과의 대조는
// matches가 한다. 대상을 좁힌 작업 진행 답은 그 입력 하나만 싣는다.
function parseReply(body: unknown, path: string): ObservationReply {
  const shape = parseReplyShape(body, path);
  let target: ObservationTarget;
  if ((shape.view === "job_progress" || shape.view === "alerts") && shape.target !== null) target = parseInputTarget(shape.target, `${path}.target`);
  else target = parseTarget(shape.view, shape.target, "", `${path}.target`);
  const observation = parseObservation(shape.view, shape.observation, `${path}.observation`);
  if (shape.view === "job_progress" && target !== null && observation.state === "observed") {
    const inputs = (observation as JobProgressObservation).inputs;
    const only = (target as { input_job_id: string }).input_job_id;
    if (inputs.length > 1 || inputs.some((entry) => entry.input_job_id !== only)) throw new SchemaError("malformed", `${path}.observation.inputs`);
  }
  return { in_reply_to: shape.in_reply_to, view: shape.view, target, observation };
}

const sameTarget = (a: unknown, b: unknown): boolean => {
  if (a === null || b === null) return a === b;
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
};

// 답은 물은 보기와 대상을 되풀이해야 한다. 기다리는 묻기의 본문(Awaited.body)이 없으면 대조할 수 없어 받지 않는다(reply_mismatch).
// refused 답도 같다: 다른 대상을 되풀이한 refused가 이 묻기의 "답하지 않음"으로 읽히지 않게.
const sameLookup = (body: unknown, awaited: Awaited): boolean => {
  const reply = body as ObservationReply;
  const asked = awaited.body;
  return isPlainObject(asked) && asked.view === reply.view && sameTarget(asked.target, reply.target);
};

// 감독만 묻는다. 효과가 없고 세대를 싣지 않으므로 접수가 닫혀도 받는다(조회의 공통 규칙). 정책이 어긋난 연결에서는 받지 않는다(D-72):
// 관측 값은 계약 판이 뜻을 고정한 사실이 아니고(후보 내용 조회와 같은 이유), 그 연결에서는 관측이 도울 새 일도 막힌다.
const observationLookup: ExchangeSpec = {
  class: "query",
  from: ["supervisor"],
  duringClosedIntake: true,
  duringPolicyMismatch: false,
  parse: (body) => parseLookup(body, "body"),
};
// 현관만 답한다. in_reply_to가 이 연결에서 기다리는 observation_lookup을 가리켜야 하고, 답의 view·target이 그 묻기의 본문과 같아야 한다.
const observationReply: ExchangeSpec = {
  class: "query",
  from: ["front-door"],
  duringClosedIntake: true,
  duringPolicyMismatch: false,
  parse: (body) => parseReply(body, "body"),
  answers: (awaitedAction) => awaitedAction === "observation_lookup",
  matches: sameLookup,
};

// 이 묶음의 본문이 가질 수 있는 칸 이름 전부. 금지 이름과 부딪히지 않는다는 것을 시험이 본다.
export const OBSERVATION_FIELD_NAMES: readonly string[] = Object.freeze([
    "view",
    "input_job_id",
    "target",
    "service",
    "publication_job_id",
    "in_reply_to",
    "observation",
    "state",
    "observed_at",
    "statuses",
    "inputs",
    "intake",
    "stage",
    "seq",
    "stop_cause",
    "truncated",
    "alerts",
    "group_digest",
    "status",
    "services",
    "updated_at",
    "publication",
    "pr_number",
]);

export const OBSERVATION_BUNDLE: Bundle = {
  name: "observations",
  actions: {
    observation_lookup: observationLookup,
    observation_reply: observationReply,
  },
};
