// 모델의 실패가 결과의 항목 하나가 되고, 감독이 그 항목만 믿는 규칙. 표본의 칸은 test/supervisor/accounts/judge.test.ts와 같은 비식별 표본에서 왔다.
import { expect, test } from "bun:test";
import { canonicalJson, limits as contract, type Result, resultDigest } from "../../src/contract/v1/index.ts";
import { parseResult } from "../../src/contract/v1/result.ts";
import { failureItem, failureOf, withoutFailure } from "../../src/diagnosis/failure.ts";
import { LIMITS } from "../../src/diagnosis/limits.ts";
import { buildResult, finishedByModel, type MemoInput } from "../../src/diagnosis/memo.ts";
import { ModelStream } from "../../src/diagnosis/model-stream.ts";
import type { QueryRecord } from "../../src/diagnosis/shared.ts";
import { type Cause, RULES, type Verdict } from "../../src/supervisor/accounts/judge.ts";
import { releaseResult } from "../../src/supervisor/scheduler/result-release.ts";
import { resultBody } from "../../src/supervisor/scheduler/result-store.ts";

const RESET = 1_900_000_000;
const PRIVATE = "req_011 someone@example.com Example Org";
const query = (over: Partial<QueryRecord> = {}): QueryRecord => ({ id: "Q1", family: "kube", target: "/api/v1/pods", window: null, outcome: "ok", code: null, next: null, cursor: null, ...over });
const build = (over: Partial<MemoInput> = {}) => buildResult({ text: "요약: 끝", queries: [query()], stop: null, complete: true, forbidden: [], limits: LIMITS, ...over });
const verdict = (cause: Cause, opensAt: number | null = null): Verdict => ({ cause, ...RULES[cause], opensAt });
const LIMITED = verdict("usage_limit_reached", RESET * 1000);
const marks = (result: Result) => result.items.filter(({ text }) => text.startsWith("모델 실패:")).map(({ text }) => text);

const limitLine = (status: string, resetsAt: unknown = RESET) => ({ type: "rate_limit_event", rate_limit_info: { status, resetsAt } });
const assistant = (error: string, over: object = {}) => ({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: PRIVATE }] }, is_api_error_message: true, error, ...over });
const ended = (status: number | null, over: object = {}) => ({ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", api_error_status: status, result: PRIVATE, ...over });
const SUCCESS = { type: "result", subtype: "success", is_error: false };
const flow = (type: string) => ({ type: "stream_event", event: { type } });
const WEEKLY = [assistant("rate_limit"), ended(429, { api_error: "usage_limit_reached" })];

test("모델이 끝난 모습이 판정의 이름과 응답이 준 시각만 든 항목이 된다", () => {
  const cases: readonly (readonly [string, readonly object[], string | null, ("ok" | "failed")?])[] = [
    ["구독 한도", [limitLine("rejected"), ...WEEKLY], "usage_limit_reached 1900000000000"],
    ["구독 한도, 뒤에 온 경고는 거절의 시각을 덮지 않는다", [limitLine("rejected"), limitLine("allowed_warning", RESET + 900), ...WEEKLY], "usage_limit_reached 1900000000000"],
    ["구독 한도, 시각을 준 줄이 없음", WEEKLY, "usage_limit_reached -"],
    ["구독 한도, 시각이 깨짐", [limitLine("rejected", "soon"), ...WEEKLY], "usage_limit_reached -"],
    ["세부 원인 없는 429는 한도가 아니다", [limitLine("rejected"), assistant("rate_limit"), ended(429)], "unclear_429 -"],
    ["상태 코드뿐인 429", [ended(429)], "unclear_429 -"],
    ["인증 실패", [assistant("authentication_failed"), ended(401)], "subscription_auth_failed -"],
    ["이름 없는 401", [ended(401)], "unrecognized -"],
    ["접근 정책", [assistant("oauth_org_not_allowed"), ended(403)], "access_policy -"],
    ["결제", [assistant("billing_error"), ended(402)], "subscription_billing -"],
    ["400", [assistant("invalid_request"), ended(400)], "unclear_400 -"],
    ["과부하", [assistant("overloaded"), ended(529)], "unrecognized -"],
    ["다른 까닭으로 멈춤", [ended(null, { subtype: "error_max_turns", terminal_reason: "max_turns" })], "stopped -"],
    ["결과 줄 없이 죽음", [limitLine("rejected"), assistant("rate_limit")], "no_result -"],
    ["result 뒤에 온 assistant의 오류는 앞선 result의 근거가 아니다", [ended(429, { api_error: "usage_limit_reached" }), assistant("rate_limit")], "no_result -"],
    ["result 뒤에 온 한도의 거절은 앞선 result의 시각이 아니다", [...WEEKLY, limitLine("rejected")], "no_result -"],
    ["result 뒤에 다시 시작한 턴", [...WEEKLY, { type: "stream_event", event: { type: "message_stop" } }], "no_result -"],
    ["result 뒤의 재시도", [...WEEKLY, { type: "system", subtype: "api_retry", error: "rate_limit" }], "no_result -"],
    ["새 result가 오면 그것이 끝이다", [ended(401), ...WEEKLY], "usage_limit_reached -"],
    ["result 뒤의 경고와 알림은 끝을 되돌리지 않는다", [limitLine("rejected"), ...WEEKLY, limitLine("allowed_warning"), { type: "system", subtype: "status" }, { type: "new_notice" }], "usage_limit_reached 1900000000000"],
    ["정상 완료 뒤의 경고와 알림", [{ type: "result", subtype: "success", is_error: false }, limitLine("allowed_warning"), { type: "system", subtype: "status" }, { type: "new_notice" }], null, "ok"],
    ["정상 완료 뒤에 홀로 온 응답의 끝", [SUCCESS, flow("message_stop")], null, "ok"],
    ["정상 완료 뒤의 알림과 응답의 끝", [SUCCESS, { type: "system", subtype: "status" }, flow("message_stop")], null, "ok"],
    ["정상 완료 뒤에 시작한 응답", [SUCCESS, flow("message_start")], "no_result -", "ok"],
    ["정상 완료 뒤에 시작해 끝난 응답", [SUCCESS, flow("message_start"), flow("message_stop")], "no_result -", "ok"],
    ["정상 완료와 응답의 끝 뒤에 시작한 응답", [SUCCESS, flow("message_stop"), flow("message_start")], "no_result -", "ok"],
    ["정상 완료와 응답의 끝 뒤에 온 오류", [SUCCESS, flow("message_stop"), assistant("rate_limit")], "no_result -", "ok"],
    ["다른 까닭으로 멈춘 뒤의 응답의 끝", [ended(null, { subtype: "error_max_turns", terminal_reason: "max_turns" }), flow("message_stop")], "no_result -"],
    ["재시도 줄은 assistant의 오류가 아니다", [{ type: "system", subtype: "api_retry", error: "authentication_failed" }, ended(401)], "unrecognized -"],
    ["정상 종료와 오류가 부딪힘", WEEKLY, "unrecognized -", "ok"],
    ["경고 뒤의 정상 완료", [limitLine("rejected"), assistant("rate_limit"), { type: "result", subtype: "success", is_error: false }], null, "ok"],
  ];
  for (const [name, lines, written, exit = "failed"] of cases) {
    const stream = new ModelStream(LIMITS);
    for (const line of lines) stream.push(line);
    const result = build({ failure: stream.verdict(exit) });
    expect([name, marks(result)]).toEqual([name, written === null ? [] : [`모델 실패: ${written}`]]);
    for (const word of PRIVATE.split(" ")) expect([name, JSON.stringify(result).includes(word)]).toEqual([name, false]);
  }
});

test("읽는 쪽은 쓴 판정을 그대로 돌려받고, 비밀 검사와 보관을 지나도 같다", () => {
  for (const cause of Object.keys(RULES) as Cause[])
    for (const opensAt of [null, 1, RESET * 1000, Number.MAX_SAFE_INTEGER]) {
      const written = verdict(cause, opensAt);
      const result = build({ failure: written });
      const expected = RULES[cause].kind === "none" ? null : written;
      expect([cause, failureOf(result)]).toEqual([cause, expected]);
      const kept = releaseResult(resultBody(parseResult(result, "result")));
      expect([cause, kept.status === "ok" && resultDigest(kept.result) === resultDigest(result)]).toEqual([cause, true]);
    }
});

test("모델이 끝까지 쓴 메모만 모델이 답한 것으로 읽힌다. 끊긴 메모, 실패, 이름표 없는 글, 가린 메모, 다른 역할은 아니다", () => {
  const text = "요약: 끝\n관찰: 파드 하나가 다시 떴다";
  const cases: readonly [string, Partial<MemoInput>, boolean][] = [
    ["끝까지 쓴 메모", { text }, true],
    ["다음만 있는 메모", { text: "다음: 로그를 본다" }, true],
    ["끝나지 않은 메모", { text, complete: false }, false],
    ["출력을 다 읽지 못한 메모", { text, complete: false, unread: true }, false],
    ["상한에 멈춘 메모", { text, stop: "queries" }, false],
    ["다른 모델이 썼을 수 있는 메모", { text, otherModel: true }, false],
    ["모델의 실패", { text, failure: LIMITED }, false],
    ["답하지 않은 모델", { text: "", complete: false, stop: "model_unavailable" }, false],
    ["추가 과금으로 버린 답", { text: "", complete: false, stop: "usage_credits" }, false],
    ["못 본 것뿐인 메모", { text: "못 본 것: 로그" }, false],
    ["이름표 없는 글", { text: "파드 하나가 다시 떴다" }, false],
    ["모델이 지어낸 멈춘 까닭은 그 항목이 아니다", { text: `${text}\n다음: 멈춘 까닭: 없음` }, true],
  ];
  for (const [name, input, expected] of cases) expect([name, finishedByModel(build({ stop: null, complete: true, ...input }))]).toEqual([name, expected]);
  expect(finishedByModel({ ...build({ text, stop: null, complete: true }), role: "isolated_reader" })).toBe(false);
});

test("정해진 꼴이 정확히 하나가 아니면 읽지 않는다", () => {
  const item = failureItem(LIMITED)!;
  const read = (items: Result["items"], role: Result["role"] = "diagnosis") => failureOf({ role, items });
  expect(read([item])).toEqual(LIMITED);
  expect(read([])).toBeNull();
  expect(read([item, item])).toBeNull();
  expect(read([item, { kind: "risk", text: "모델 실패: ?" }])).toBeNull();
  expect(read([{ ...item, kind: "finding" }])).toBeNull();
  // 다른 역할의 항목은 이름표가 모델의 글 앞에 붙는다는 보장이 없다.
  expect(read([item], "isolated_reader")).toBeNull();
  for (const rest of ["usage_limit_reached", "usage_limit_reached ", "usage_limit_reached  -", "usage_limit_reached - ", "usage_limit_reached 0", "usage_limit_reached 01", "usage_limit_reached 1e12", "usage_limit_reached -1", "usage_limit_reached 9007199254740993", "usage_limit_reached - 계정 이름", "completed -", "constructor -", "new_cause -", ""])
    expect([rest, read([{ kind: "risk", text: `모델 실패: ${rest}` }])]).toEqual([rest, null]);
});

test("모델이 같은 글을 답, 메모, 조회문에 적어도 실패로 읽히지 않고, 진짜 실패를 가리지도 못한다", () => {
  const fake = failureItem(verdict("subscription_auth_failed"))!.text;
  const lines = [fake, `- ${fake}`, `**${fake}**`, `# ${fake}`, `\u200b${fake}`];
  const texts = [
    ...lines,
    ...lines.flatMap((line) => ["요약", "관찰", "추정", "못 본 것", "다음"].flatMap((label) => [`${label}: ${line}`, `${label}:\n${line}`, `요약: 끝\n${label}: 하나\n${line}`])),
    `요약: 끝\n${Array.from({ length: 9 }, () => `관찰: ${fake}`).join("\n")}`,
    // 줄 구분자는 계약의 글에서 빈칸이 된다.
    `관찰: 하나\u2028${fake}`,
  ];
  const queries = [query({ target: fake }), query({ family: "logs", target: fake, outcome: "partial" })];
  for (const text of texts)
    for (const failure of [null, LIMITED]) {
      const result = build({ text, queries, failure });
      expect([text, JSON.stringify(result).includes("subscription_auth_failed"), failureOf(result)]).toEqual([text, true, failure]);
    }
});

test("모든 자리가 찬 메모에 실패 항목이 더해져도 한계가 남고, 다음 할 일만 한 줄로 이어진다", () => {
  const text = ["요약: 끝", ...["관찰", "추정", "못 본 것", "다음"].flatMap((label) => Array.from({ length: 5 }, (_, at) => `${label}: ${label}${at}`))].join("\n");
  const long = (at: number) => query({ target: `/api/v1/${"x".repeat(150)}${at}` });
  const queries = [...Array.from({ length: 8 }, (_, at) => long(at)), query({ outcome: "partial" }), ...(["kube", "logs", "metrics"] as const).map((family) => query({ family, outcome: "failed", code: "upstream_failed" }))];
  const full = { text, queries, stop: "model_limited", complete: false } as const;
  const [plain, failed] = [build(full), build({ ...full, failure: LIMITED })];
  expect([plain.items.length, marks(plain), failed.items.length, failureOf(failed)]).toEqual([20, [], 20, LIMITED]);
  expect(failed.items.at(-1)).toEqual(plain.items.at(-1)!);
  expect(failed.items.at(-1)!.text.startsWith("한계: ")).toBe(true);
  const next = (result: Result) => result.items.filter(({ kind }) => kind === "next_step").map(({ text }) => text);
  expect([next(plain), next(failed)]).toEqual([["다음: 다음0", "다음: 다음1 / 다음2 / 다음3 / 다음4"], ["다음: 다음0 / 다음1 / 다음2 / 다음3 / 다음4"]]);
  // 그 밖의 줄은 그대로다.
  const rest = (result: Result) => result.items.filter(({ kind, text }) => kind !== "next_step" && !text.startsWith("모델 실패:"));
  expect(rest(failed)).toEqual(rest(plain));
  // 자리가 남으면 아무 줄도 잇지 않는다.
  const roomy = { ...full, queries: [query()] };
  expect(withoutFailure(build({ ...roomy, failure: LIMITED }))).toEqual(build(roomy));
});

const bytesOf = (result: Result) => Buffer.byteLength(canonicalJson(result));
const isCut = ({ text }: Result["items"][number]) => text.endsWith("…(줄임)");
// 긴 줄 열둘. pad는 한 바이트씩 크기를 맞추는 요약의 길이이고, tail은 "다음:" 줄의 끝에 붙는다.
const crowded = (pad: number, tail = "") =>
  [`요약: ${"x".repeat(pad)}`, ...([["관찰", 5], ["추정", 3], ["못 본 것", 2], ["다음", 2]] as const).flatMap(([label, count]) => Array.from({ length: count }, (_, at) => `${label}: ${"가".repeat(410)}${at}끝${label === "다음" ? tail : ""}`))].join("\n");
const UNCLEAR = { stop: "model_throttled", complete: false } as const;
// 실패 항목이 없는 메모가 상한에서 room바이트 모자라게 하는 요약의 길이.
const padFor = (room: number, tail = "") => {
  const base = bytesOf(build({ ...UNCLEAR, text: crowded(100, tail) }));
  return 100 + contract.RESULT_MAX_BYTES - room - base;
};

test("실패 항목 때문에 전체 크기를 넘으면 가장 긴 줄 하나에서 넘친 만큼만 준다", () => {
  const failure = verdict("unclear_429");
  // 0과 40은 항목이 들어가며 넘치고, 80은 들어가고도 남는다.
  for (const room of [0, 40, 80]) {
    const text = crowded(padFor(room));
    const [plain, failed] = [build({ ...UNCLEAR, text }), build({ ...UNCLEAR, text, failure })];
    expect([room, bytesOf(plain), plain.items.filter(isCut).length]).toEqual([room, contract.RESULT_MAX_BYTES - room, 0]);
    expect([room, failureOf(failed)]).toEqual([room, failure]);
    const shown = withoutFailure(failed);
    const changed = shown.items.flatMap((item, at) => (item.text === plain.items[at]!.text ? [] : [[item, plain.items[at]!] as const]));
    expect([room, shown.summary === plain.summary, shown.items.length - plain.items.length, changed.length]).toEqual([room, true, 0, room === 80 ? 0 : 1]);
    for (const [item, before] of changed) {
      expect([item.kind, isCut(item), before.text.startsWith(item.text.slice(0, -"…(줄임)".length))]).toEqual(["next_step", true, true]);
      // 한글 한 글자보다 더 덜지 않는다.
      const left = contract.RESULT_MAX_BYTES - bytesOf(failed);
      expect([room, left >= 0 && left < 3]).toEqual([room, true]);
    }
  }
});

test("한 줄로 모자라게 넘치면 모든 줄의 상한을 낮추고, 줄인 글도 전체 상한과 비밀 검사를 지난다", () => {
  const failure = verdict("unclear_429");
  const over = build({ ...UNCLEAR, text: ["요약", "관찰", "추정", "못 본 것", "다음"].flatMap((label) => Array.from({ length: 5 }, () => `${label}: ${"가".repeat(2_000)}`)).join("\n"), failure });
  expect([bytesOf(over) <= contract.RESULT_MAX_BYTES, over.items.filter(isCut).length > 1, failureOf(over)]).toEqual([true, true, failure]);
  // 한 바이트가 넘쳐 닫는 따옴표까지만 잘리면 token="가 다음 줄의 따옴표와 이어져 비밀의 꼴이 된다. 그런 글은 내지 않고 상한을 낮춘다.
  const tail = ' token="" 가가가';
  const item = bytesOf(build({ failure })) - bytesOf(build());
  const text = crowded(padFor(item - 1, tail), tail);
  expect(build({ ...UNCLEAR, text }).items.filter(({ text: line }) => line.endsWith(tail))).toHaveLength(2);
  const lowered = build({ ...UNCLEAR, text, failure });
  expect([bytesOf(lowered) <= contract.RESULT_MAX_BYTES, lowered.items.filter(({ text: line }) => line.includes("token=")), lowered.items.filter(isCut).length, failureOf(lowered)]).toEqual([true, [], 12, failure]);
});

// 정상으로 끝난 메모의 바이트는 실패 항목을 다루는 규칙에 흔들리지 않는다.
test("실패 항목이 없는 메모는 전체 크기를 넘으면 모든 줄의 상한을 함께 낮춘다", () => {
  const cut = (label: string) => `${label}: ${"가".repeat(345 - label.length - 2)}…(줄임)`;
  const lines = [...Array(5).fill("관찰"), ...Array(3).fill("추정"), ...Array(2).fill("못 본 것"), ...Array(2).fill("다음")].map(cut);
  const kinds = { "관찰": "finding", "추정": "question", "못 본 것": "risk", "다음": "next_step" } as const;
  expect(build({ text: crowded(1_000) })).toEqual({
    role: "diagnosis",
    outcome: "completed",
    summary: `${"x".repeat(895)}…(줄임)`,
    items: [
      ...lines.map((text) => ({ kind: kinds[text.slice(0, text.indexOf(":")) as keyof typeof kinds], text })),
      { kind: "finding", text: "본 곳: Kubernetes 상태 /api/v1/pods" },
      { kind: "risk", text: "한계: 저장소 선언과는 대조하지 않았다. 로그, 지표: 조회하지 않았다." },
    ],
    refs: [],
  });
});

test("보일 결과에서는 이름표가 붙은 항목만 빠지고, 모르는 이름이어도 빠지며, 다른 역할의 결과는 그대로다", () => {
  const plain = build({ stop: "model_limited" });
  expect(withoutFailure(build({ stop: "model_limited", failure: LIMITED }))).toEqual(plain);
  expect(withoutFailure({ ...plain, items: [{ kind: "risk", text: "모델 실패: new_cause -" }, ...plain.items] })).toEqual(plain);
  const other: Result = { ...plain, role: "isolated_reader", items: [failureItem(LIMITED)!] };
  expect(withoutFailure(other)).toEqual(other);
});
