import { expect, test } from "bun:test";
import { ModelStream } from "../../src/diagnosis/model-stream.ts";
import { MODEL_TOOLS } from "../../src/diagnosis/relay-routes.ts";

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
  return [stream.memo, stream.ended, stream.dropped];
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
