import { expect, test } from "bun:test";
import { MODEL } from "../../src/diagnosis/limits.ts";
import { ModelStream } from "../../src/diagnosis/model-stream.ts";
import { MODEL_TOOLS } from "../../src/diagnosis/relay-routes.ts";
import { CREDITS_OFF, CREDITS_ON, limitEvent, placed } from "../claude/limit-infos.ts";

// 닫힌 것은 다음 부름이 거절돼야 모델이 안다. 메모의 몫만 남기고 닫으면 그 헛부름이 메모의 몫을 먹는다.
test("출력: 메모 3,000과 응답 하나의 몫이 12,000 안에 남아 있을 때 닫는다", () => {
  const stream = new ModelStream({ tokens: 200_000, outputTokens: 12_000, memoOutputTokens: 3_000 });
  stream.push({ type: "system", subtype: "init", tools: MODEL_TOOLS });
  const closed: (string | null)[] = [];
  for (let at = 0; at < 4; at += 1) {
    stream.push({ type: "stream_event", event: { type: "message_start", message: { id: `m${at}`, usage: { input_tokens: 10, output_tokens: 1 } } } });
    stream.push({ type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 2_000 } } });
    closed.push(stream.close);
  }
  expect([closed, stream.halt, stream.output]).toEqual([[null, null, null, "output"], null, 8_000]);
});

type Response = { readonly text: string; readonly stop: string | null };
function written(...responses: readonly Response[]) {
  const stream = new ModelStream({ tokens: 200_000, outputTokens: 12_000, memoOutputTokens: 3_000 });
  stream.push({ type: "system", subtype: "init", tools: MODEL_TOOLS });
  const send = (event: object) => stream.push({ type: "stream_event", event });
  responses.forEach(({ text, stop }, at) => {
    send({ type: "message_start", message: { id: `m${at}`, usage: { input_tokens: 10, output_tokens: 1 } } });
    send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
    if (stop === null) return;
    send({ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 10 } });
    send({ type: "message_stop" });
  });
  return [stream.written.text, stream.written.ended, stream.written.dropped];
}

// 상한에서 끊기면 Claude Code는 끊긴 자리부터 이어 쓰라고 시킨다. 모델이 따르지 않고 새 줄부터 쓰면 앞의 조각은 끝내 이어지지 않는다.
test("응답 상한에서 끊긴 줄은 이어 쓴 것만 싣는다", () => {
  const cut = "요약: 원인은 메모리다.\n관찰: 재시작은 7번이 아니";
  expect(written({ text: cut, stop: "end_turn" })).toEqual([cut, true, false]);
  expect(written({ text: cut, stop: "max_tokens" })).toEqual(["요약: 원인은 메모리다.\n", false, true]);
  expect(written({ text: cut, stop: "max_tokens" }, { text: "라 3번이다.", stop: "end_turn" })).toEqual([`${cut}라 3번이다.`, true, false]);
  for (const next of ["다음: 상한을 본다.", "\n다음: 상한을 본다.", "- **다음:** 상한을 본다."]) expect(written({ text: cut, stop: "max_tokens" }, { text: next, stop: "end_turn" })).toEqual([`요약: 원인은 메모리다.\n${next}`, true, true]);
  // 거절로 끝난 응답도 쓰다 만 글이다.
  expect(written({ text: cut, stop: "refusal" })).toEqual(["요약: 원인은 메모리다.\n", false, true]);
});

// 글과 도구 부름을 차례대로 낸다. 글은 응답 하나이고, 도구는 바로 앞 글과 같은 응답에서 부른다.
function called(...steps: readonly (Response | { readonly tool: string })[]) {
  const stream = new ModelStream({ tokens: 200_000, outputTokens: 12_000, memoOutputTokens: 3_000 });
  stream.push({ type: "system", subtype: "init", tools: MODEL_TOOLS });
  const send = (event: object) => stream.push({ type: "stream_event", event });
  steps.forEach((step, at) => {
    if ("tool" in step) return send({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: `t${at}`, name: `mcp__observation__${step.tool}`, input: {} } });
    send({ type: "message_start", message: { id: `m${at}`, usage: { input_tokens: 10, output_tokens: 1 } } });
    if (step.text !== "") send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: step.text } });
    // 도구를 부른 응답은 그 부름 뒤에 끝난다.
    if (step.stop !== null && step.stop !== "tool_use") send({ type: "message_delta", delta: { stop_reason: step.stop }, usage: { output_tokens: 10 } });
  });
  return [stream.written.text, stream.written.ended, stream.written.dropped];
}
const NOTE = { tool: "note_causes" };
const before = (text: string) => ({ text, stop: "tool_use" });
const end = (text: string) => ({ text, stop: "end_turn" });
const cut = (text: string) => ({ text, stop: "max_tokens" });

test("원인을 넘기는 도구 앞뒤의 글: 끊긴 줄을 정리한 뒤 내용이 있는 마지막 것이 메모다", () => {
  const memo = "요약: 재시작\n관찰: OOMKilled\n추정: 상한 부족\n다음: 상한 확인";
  const kept = [memo, true, false];
  // 도구 뒤에 내용이 없다.
  for (const after of [[], [end("")], [end("메모를 마쳤다.")], [end("요약:")], [end("메모를 마쳤다.\n요약:")], [end("요약: \u200b")], [end("요약:\n관찰:\n- **추정:**")], [cut("요약: 미완"), end("\n")], [{ text: "요약: 원인은 메모", stop: null }]])
    expect([after, called(before(memo), NOTE, ...after)]).toEqual([after, kept]);
  // 요약 없이 써도 메모다.
  const items = memo.slice(memo.indexOf("관찰"));
  expect(called(before(items), NOTE, end(""))).toEqual([items, true, false]);
  // 다시 쓴 메모가 있으면 그것이다. 이어 써야 이름표가 되는 글도 같다.
  expect(called(before(memo), NOTE, end("요약: 교정\n관찰: 다시 확인"))).toEqual(["요약: 교정\n관찰: 다시 확인", true, false]);
  expect(called(before(memo), NOTE, cut("정정"), end("요약: 배포 문제"))).toEqual(["요약: 배포 문제", true, true]);
  // 다시 쓰다 끊겼으면 끝까지 온 앞의 메모다. 앞에 메모가 없으면 끊긴 것이라도 쓰고, 끝까지 썼는지와 줄을 뺐는지도 고른 글의 것이다.
  const torn = { text: "요약: 교정\n관찰: 재시", stop: null };
  expect(called(before(memo), NOTE, torn)).toEqual(kept);
  expect(called(before("이제 원인을 넘긴다."), NOTE, torn)).toEqual(["요약: 교정\n", false, true]);
  // 여러 번 불렀으면 내용이 있는 마지막 것이다.
  expect(called(before("요약: 처음"), NOTE, before(memo), NOTE, before("다시 넘긴다."), NOTE, end(""))).toEqual(kept);
  // 이름표를 쓰지 않은 글은 메모를 밀어내지 못하지만, 그것뿐이면 버리지 않는다.
  expect(called(before("이제 원인을 넘긴다."), NOTE, end(memo))).toEqual(kept);
  expect(called(before("이제 원인을 넘긴다."), NOTE, end("상한이 낮아 죽었다."))).toEqual(["상한이 낮아 죽었다.", true, false]);
  expect(called(before("상한이 낮아 죽었다."), NOTE, end(""))).toEqual(["상한이 낮아 죽었다.", true, false]);
  // 조회를 더 했으면 앞의 메모는 낡은 것이다.
  for (const tools of [[{ tool: "kube_get" }], [NOTE, { tool: "kube_get" }], [{ tool: "kube_get" }, NOTE]]) expect([tools, called(before(memo), ...tools, end(""))]).toEqual([tools, ["", true, false]]);
});

// 글 하나를 끝까지 쓴 턴과, 그 끝에서 밖으로 보이는 값 전부.
const streamed = (event: object) => ({ type: "stream_event", event });
const INIT = { type: "system", subtype: "init", tools: MODEL_TOOLS };
const TURN: readonly object[] = [
  INIT,
  streamed({ type: "message_start", message: { id: "m0", model: MODEL.name, usage: { input_tokens: 10, output_tokens: 1 } } }),
  streamed({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  streamed({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "요약: 끝" } }),
  { type: "assistant", message: { id: "m0", model: MODEL.name } },
  streamed({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } }),
  streamed({ type: "message_stop" }),
  { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", terminal_reason: "completed" },
];
const LIMITED: readonly object[] = [
  INIT,
  limitEvent({ status: "rejected", resetsAt: 1_800_000_000 }),
  { type: "assistant", message: { id: "x", model: "<synthetic>" }, error: "rate_limit" },
  { type: "result", subtype: "success", is_error: true, api_error_status: 429, api_error: "usage_limit_reached" },
];
function seen(events: readonly object[], exit: "ok" | "failed") {
  const stream = new ModelStream({ tokens: 200_000, outputTokens: 12_000, memoOutputTokens: 3_000 });
  const known = events.every((event) => stream.push(event));
  const { halt, close, failure, used, message } = stream;
  const { text: memo, ended, dropped } = stream.written;
  return { known, halt, close, failure, memo, ended, dropped, used, message, reason: stream.reason(exit), verdict: stream.verdict(exit) };
}

const ended = (change: object, ...after: object[]) => {
  const stream = new ModelStream({ tokens: 200_000, outputTokens: 12_000, memoOutputTokens: 3_000 });
  for (const event of [...TURN.slice(0, -1), { ...TURN.at(-1), ...change }, ...after]) stream.push(event);
  return [stream.settled, stream.written.text, stream.verdict("ok").cause];
};

test("마지막 결과가 실패를 함께 적었으면 성공이라고 적혀도 완료가 아니고, 글과 계정의 판정은 그대로다", () => {
  // 실제 2.1.358이 정상과 재시도 뒤의 정상에서 적은 값이다.
  for (const change of [{}, { api_error_status: null }, { stop_reason: "stop_sequence" }, { api_error: null, api_error_code: null, api_error_type: null }]) expect([change, ...ended(change)]).toEqual([change, true, "요약: 끝", "completed"]);
  for (const change of [{ stop_reason: "refusal" }, { stop_reason: "max_tokens" }, { stop_reason: "pause_turn" }, { api_error_status: 429 }, { api_error: "overloaded" }, { api_error_code: "x" }, { api_error_type: "invalid_request_error" }, { api_error_new: "x" }]) expect([change, ...ended(change)]).toEqual([change, false, "요약: 끝", "completed"]);
  // 정상 끝에 늘 있는 칸이 빠졌거나 모르는 이름이다. 계정의 판정은 빠진 칸을 정상으로 읽는다.
  for (const change of [{ subtype: undefined }, { terminal_reason: undefined }, { stop_reason: undefined }, { stop_reason: null }, { stop_reason: "tool_use" }, { stop_reason: "new_reason" }]) expect([change, ...ended(change)]).toEqual([change, false, "요약: 끝", "completed"]);
  expect(ended({ terminal_reason: "aborted_streaming" })).toEqual([false, "요약: 끝", "stopped"]);
  // 턴이 result로 끝나지 않았거나, 실패라고 적은 result가 0으로 끝난 것.
  expect(ended({}, { type: "system", subtype: "api_retry" })).toEqual([false, "요약: 끝", "no_result"]);
  expect(ended({ is_error: true, terminal_reason: "api_error" })).toEqual([false, "요약: 끝", "unrecognized"]);
});

test("응답을 시작한 모델이 부탁한 것과 다르거나 없으면 멈추지 않고 알린다", () => {
  const other = (...models: (string | undefined)[]) => {
    const stream = new ModelStream({ tokens: 200_000, outputTokens: 12_000, memoOutputTokens: 3_000 });
    stream.push(INIT);
    models.forEach((model, at) => stream.push(streamed({ type: "message_start", message: { id: `m${at}`, model, usage: { input_tokens: 10 } } })));
    return [stream.otherModel, stream.halt];
  };
  expect(other()).toEqual([false, null]);
  expect(other(MODEL.name, `${MODEL.name}-20261101`)).toEqual([false, null]);
  // 하나라도 다르면 뒤의 응답이 맞아도 남는다: 조사의 일부가 다른 모델의 것이다.
  for (const model of ["claude-haiku-5-5", `${MODEL.name}-fast`, `${MODEL.name}-2026110`, "<synthetic>", undefined]) expect([model, ...other(model, MODEL.name)]).toEqual([model, true, null]);
});

test("응답의 시작과 assistant 줄에 적힌 모델이 하나라도 부탁한 것과 다르면 알린다. 지어낸 오류 줄은 모델의 응답이 아니다", () => {
  const other = (model: string | undefined) => {
    const stream = new ModelStream({ tokens: 200_000, outputTokens: 12_000, memoOutputTokens: 3_000 });
    for (const event of TURN) stream.push((event as { type: string }).type === "assistant" ? { type: "assistant", message: { id: "m0", model } } : event);
    return [stream.otherModel, stream.halt, stream.settled];
  };
  for (const model of [MODEL.name, `${MODEL.name}-20261101`, "<synthetic>"]) expect([model, ...other(model)]).toEqual([model, false, null, true]);
  for (const model of ["claude-haiku-5-5", `${MODEL.name}-fast`, undefined]) expect([model, ...other(model)]).toEqual([model, true, null, true]);
});

test.each(CREDITS_OFF)("추가 과금이 켜졌다는 표시가 아니면 어느 자리에 몇 번 와도 끝의 모든 값이 그대로다: %s", (_, info) => {
  const [fine, limited] = [seen(TURN, "ok"), seen(LIMITED, "failed")];
  expect([fine.halt, fine.memo, fine.verdict.cause, limited.reason, limited.verdict.opensAt]).toEqual([null, "요약: 끝", "completed", "model_limited", 1_800_000_000_000]);
  for (const events of placed(TURN, limitEvent(info))) expect(seen(events, "ok")).toEqual(fine);
  for (const events of placed(LIMITED, limitEvent(info))) expect(seen(events, "failed")).toEqual(limited);
});

test.each(CREDITS_ON)("추가 과금이 켜져 있으면 언제 알아도 멈추고, 먼저 선 다른 까닭도 덮는다: %s", (_, info) => {
  for (const events of placed(TURN, limitEvent(info))) expect(seen(events, "ok").halt).toBe("usage_credits");
  const drifted = [{ ...INIT, tools: [...MODEL_TOOLS, "Bash"] }, limitEvent(info)];
  expect([seen(drifted.slice(0, 1), "ok").halt, seen(drifted, "ok").halt]).toEqual(["tools_unexpected", "usage_credits"]);
});
