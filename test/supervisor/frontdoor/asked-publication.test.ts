// 관리자의 말에서 PR 부탁을 읽는 규칙(src/supervisor/frontdoor/asked-publication.ts). 원문을 읽는 차례와 답은 publication-tool.test.ts가 본다.
import { expect, test } from "bun:test";
import { isInputContent } from "../../../src/contract/v2/sources.ts";
import { SOURCE_MAX_BYTES } from "../../../src/contract/v2/limits.ts";
import { asksForPull } from "../../../src/supervisor/frontdoor/asked-publication.ts";
import { readText } from "../../files.ts";

const samples = JSON.parse(await readText("test/fixtures/asked-publication.json")) as Record<"asked" | "not_asked" | "let_through", string[]>;

test("표본의 말마다 PR 부탁인지가 정한 대로다", () => {
  expect(samples.asked.filter((request) => !asksForPull(request))).toEqual([]);
  expect(samples.not_asked.filter(asksForPull)).toEqual([]);
  // 부탁이 아닌데도 지나가는 것을 아는 말이다. 본체가 부탁으로 읽지 않아야 PR이 생기지 않는다(publication-tool.md "막지 못하는 것").
  expect(samples.let_through.filter((request) => !asksForPull(request))).toEqual([]);
});

// lead 뒤에 두 조각을 바이트로 반씩 되풀이해, 직렬화한 원문이 bytes에 꼭 맞는 말을 짓는다. 남는 바이트는 빈칸이다.
function requestOf(bytes: number, pieces: readonly [string, string], lead: string): string {
  const written = (request: string) => new TextEncoder().encode(JSON.stringify({ v: 1, request, quoted: [] }));
  const room = bytes - written(lead).length;
  const request = lead + pieces.map((piece) => piece.repeat(Math.floor(room / 2 / (written(piece).length - written("").length)))).join("");
  const full = request + " ".repeat(bytes - written(request).length);
  expect([bytes, isInputContent(written(full))]).toEqual([bytes, true]);
  return full;
}
const fastest = (request: string) => Math.min(...Array.from({ length: 5 }, () => {
  const from = performance.now();
  asksForPull(request);
  return performance.now() - from;
}));

test("원문이 상한까지 길어도 걸리는 시간은 길이를 따라 는다", () => {
  // U+FDFA는 정규화하면 열여덟 자가 된다.
  const pieces: [string, string][] = [["「", "\uFDFA"], ["'", "\uFDFA"], ["\"", "\uFDFA"], ["` ", "\uFDFA"], ["~~", "\uFDFA"], ["~~ ", "a"], ["pr ", "\uFDFA"], ["pr로 초안 ", "pr로 초안 "], ["피알", "a"], ["pr ", "a"], ["pr 올리고 ", "링크 "], ["main에 ", "올리"], ["*", "_"], ["https://", "\uFDFA"], ["\n", " "], ["pr ", "다른 올리지 "], ["[x", "✅"]];
  // PR 부탁이 앞에 있어야 거두는 말까지 견준다.
  const refused: [string, string][] = [["올리", "올리"], ["다른 ", "올리"], ["main에 바로 ", "올리"], ["다른 가나다라마바사아자차카타파하 ", "하"]];
  for (const [lead, pair] of [...pieces.map((pair) => ["", pair] as const), ...refused.map((pair) => ["PR로 ", pair] as const)]) {
    const [half, full] = [SOURCE_MAX_BYTES / 2, SOURCE_MAX_BYTES].map((bytes) => fastest(requestOf(bytes, pair, lead))) as [number, number];
    // 두 배의 글에 네 배가 걸리면 되풀이해 읽는 것이다. 20ms는 짧은 측정의 흔들림이다: 그 안에 끝나면 감독을 막지 않는다.
    expect([lead, pair, half, full, full < half * 3 + 20]).toEqual([lead, pair, half, full, true]);
  }
});
