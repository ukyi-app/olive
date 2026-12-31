// 관리자의 말에서 PR 부탁을 읽는 규칙(src/supervisor/frontdoor/asked-publication.ts). 원문을 읽는 차례와 답은 publication-tool.test.ts가 본다.
import { expect, test } from "bun:test";
import { asksForPull } from "../../../src/supervisor/frontdoor/asked-publication.ts";
import { readText } from "../../files.ts";

const samples = JSON.parse(await readText("test/fixtures/asked-publication.json")) as Record<"asked" | "not_asked", string[]>;

test("표본의 말마다 PR 부탁인지가 정한 대로다", () => {
  expect(samples.asked.filter((request) => !asksForPull(request))).toEqual([]);
  expect(samples.not_asked.filter(asksForPull)).toEqual([]);
});

test("원문의 상한까지 되풀이한 글도 감독을 오래 막지 않는다", () => {
  for (const piece of ["pr ", "pr로 초안 ", "「", "'", "~~", "main에 ", "pr 올리고 "]) {
    const from = performance.now();
    asksForPull(piece.repeat(Math.floor(65_000 / piece.length)));
    expect([piece, performance.now() - from < 2_000]).toEqual([piece, true]);
  }
});
