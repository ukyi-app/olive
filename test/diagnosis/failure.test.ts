// 모델의 실패가 결과의 항목 하나가 되고, 감독이 그 항목만 믿는 규칙. 표본의 칸은 test/supervisor/accounts/judge.test.ts와 같은 비식별 표본에서 왔다.
import { expect, test } from "bun:test";
import { type Result, resultDigest } from "../../src/contract/v1/index.ts";
import { parseResult } from "../../src/contract/v1/result.ts";
import { failureItem, failureOf, withoutFailure } from "../../src/diagnosis/failure.ts";
import { LIMITS } from "../../src/diagnosis/limits.ts";
import { buildResult, type MemoInput } from "../../src/diagnosis/memo.ts";
import { ModelStream } from "../../src/diagnosis/model-stream.ts";
import type { QueryRecord } from "../../src/diagnosis/shared.ts";
import { type Cause, RULES, type Verdict } from "../../src/supervisor/accounts/judge.ts";
import { releaseResult } from "../../src/supervisor/scheduler/result-release.ts";
import { resultBody } from "../../src/supervisor/scheduler/result-store.ts";

const RESET = 1_900_000_000;
const PRIVATE = "req_011 someone@example.com Example Org";
const query = (over: Partial<QueryRecord> = {}): QueryRecord => ({ family: "kube", target: "/api/v1/pods", window: null, outcome: "ok", code: null, next: null, cursor: null, ...over });
const build = (over: Partial<MemoInput> = {}) => buildResult({ text: "요약: 끝", queries: [query()], stop: null, complete: true, forbidden: [], limits: LIMITS, ...over });
const verdict = (cause: Cause, opensAt: number | null = null): Verdict => ({ cause, ...RULES[cause], opensAt });
const LIMITED = verdict("usage_limit_reached", RESET * 1000);
const marks = (result: Result) => result.items.filter(({ text }) => text.startsWith("모델 실패:")).map(({ text }) => text);

const limitLine = (status: string, resetsAt: unknown = RESET) => ({ type: "rate_limit_event", rate_limit_info: { status, resetsAt } });
const assistant = (error: string, over: object = {}) => ({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: PRIVATE }] }, is_api_error_message: true, error, ...over });
const ended = (status: number | null, over: object = {}) => ({ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", api_error_status: status, result: PRIVATE, ...over });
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

test("보일 결과에서는 이름표가 붙은 항목만 빠지고, 모르는 이름이어도 빠지며, 다른 역할의 결과는 그대로다", () => {
  const plain = build({ stop: "model_limited" });
  expect(withoutFailure(build({ stop: "model_limited", failure: LIMITED }))).toEqual(plain);
  expect(withoutFailure({ ...plain, items: [{ kind: "risk", text: "모델 실패: new_cause -" }, ...plain.items] })).toEqual(plain);
  const other: Result = { ...plain, role: "isolated_reader", items: [failureItem(LIMITED)!] };
  expect(withoutFailure(other)).toEqual(other);
});
