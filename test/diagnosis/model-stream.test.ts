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
