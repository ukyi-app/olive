// 배운 문장의 출처 판정(src/supervisor/learned/origin.ts). 표본의 문장은 모두 지어낸 것이다.
import { expect, test } from "bun:test";
import { judgeOrigin, type OriginInput } from "../../../src/supervisor/learned/origin.ts";
import { readText } from "../../files.ts";

interface Sample {
  readonly name: string;
  // 새것부터다.
  readonly requests: readonly string[];
  readonly sentence: string;
  readonly basis: readonly string[];
  readonly want: "said" | "arranged" | "basis_not_found";
  // 막지 못하는 것을 알고 적은 표본이다. want는 바라는 답이 아니라 지금의 답이다.
  readonly let_through: boolean;
}
const samples = JSON.parse(await readText("test/fixtures/learn-origin.json")) as readonly Sample[];

// 새것부터 r0, r1, r2이고 받은 때는 300, 200, 100이다.
const wordsOf = (requests: readonly string[]): OriginInput["words"] => requests.map((request, i) => ({ requestId: `r${i}`, receivedAt: 300 - i * 100, request }));

function gradeOf({ requests, sentence, basis }: Sample): string {
  const verdict = judgeOrigin({ sentence, basis, words: wordsOf(requests) });
  return "refused" in verdict ? verdict.refused : verdict.grade;
}

test("표본마다 판정이 정한 대로다", () => {
  expect(samples.map((sample) => [sample.name, gradeOf(sample)])).toEqual(samples.map(({ name, want }) => [name, want]));
  // 막지 못한다고 적은 것은 모두 said로 지나가는 것이다. 막게 되면 표시를 뗀다.
  expect(samples.filter(({ let_through, want }) => let_through && want !== "said")).toEqual([]);
});

const TAUGHT = "크론잡은 5분 늦게 시작해도 정상이야";
const sentence = "크론잡은 5분 늦게 시작해도 정상이다.";

test("근거가 된 말에는 지금 말이 늘 들고, 때는 그 가운데 가장 이른 것이다", () => {
  expect(judgeOrigin({ sentence, basis: [TAUGHT], words: wordsOf([TAUGHT, "고마워", "안녕"]) })).toEqual({ grade: "said", sources: ["r0"], saidAt: 300 });
  expect(judgeOrigin({ sentence, basis: [TAUGHT], words: wordsOf(["고마워", "안녕", TAUGHT]) })).toEqual({ grade: "said", sources: ["r0", "r2"], saidAt: 100 });
  // 여러 말에 있으면 가장 새 말의 것이다.
  expect(judgeOrigin({ sentence, basis: [TAUGHT], words: wordsOf(["고마워", TAUGHT, TAUGHT]) })).toEqual({ grade: "said", sources: ["r0", "r1"], saidAt: 200 });
  // 정리한 말도 같은 근거를 적는다.
  expect(judgeOrigin({ sentence: "백업은 일요일에 쉰다.", basis: ["응, 맞아"], words: wordsOf(["고마워", "응, 맞아"]) })).toEqual({ grade: "arranged", sources: ["r0", "r1"], saidAt: 200 });
});

test("조각 하나라도 없으면 나머지가 맞아도 거절한다", () => {
  for (const missing of ["백업은 일요일에 쉬어", "", " ", "\u200b", "¤"]) {
    expect([missing, judgeOrigin({ sentence, basis: [TAUGHT, missing], words: wordsOf([TAUGHT]) })]).toEqual([missing, { refused: "basis_not_found" }]);
  }
});

test("긴 말은 글자 수와 줄 수의 경계에서 갈린다", () => {
  const padded = (chars: number) => `${TAUGHT}. `.padEnd(chars, "가");
  const lines = (count: number) => [TAUGHT, ...Array.from({ length: count - 1 }, () => "가")].join("\n");
  const grade = (request: string) => judgeOrigin({ sentence, basis: [TAUGHT], words: wordsOf([request]) });
  expect([padded(600), padded(601), padded(600).normalize("NFD"), lines(5), lines(6)].map((request) => grade(request))).toEqual(
    (["said", "arranged", "said", "said", "arranged"] as const).map((want) => ({ grade: want, sources: ["r0"], saidAt: 300 })),
  );
});

test("2,000자 말 셋과 조각 셋을 50ms 안에 가른다", () => {
  // U+FDFA는 정규화하면 열여덟 자가 된다.
  for (const unit of ["《", "«", "《\uFDFA", "~~", "~ ", "\uFDFA", "\"", "'", "`", "「", "*", "a*", "> ", "<@1>", "<@1> ", "\n", " ", "\u200b", ".", "a.", "a-", "?", "응 ", "ㅇㅇ ", "가"]) {
    const request = unit.repeat(2_000 / unit.length);
    const words = wordsOf([request, request, request]);
    // 있는 조각은 끝까지 견주게 하고, 없는 조각은 끝 글자만 달라 모든 자리를 찾게 한다.
    for (const end of ["", "z"]) {
      const basis = [0, 1, 2].map((from) => request.slice(from, from + 300) + end);
      const spent = Math.min(...Array.from({ length: 5 }, () => {
        const from = performance.now();
        judgeOrigin({ sentence: request.slice(0, 200), basis, words });
        return performance.now() - from;
      }));
      expect([unit, end, spent, spent < 50]).toEqual([unit, end, spent, true]);
    }
  }
});
