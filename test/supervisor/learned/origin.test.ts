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
  readonly want: "said" | "arranged" | "basis_not_found" | "not_own_words";
  // 막지 못하는 것을 알고 적은 표본이다. want는 바라는 답이 아니라 지금의 답이다.
  readonly let_through: boolean;
  // 적은 표본은 근거가 된 말과 그 때까지 견준다. 등급만 보면 다른 말에서 찾은 것이 드러나지 않는다.
  readonly sources?: readonly string[];
  readonly said_at?: number;
}
const samples = JSON.parse(await readText("test/fixtures/learn-origin.json")) as readonly Sample[];

// 새것부터 r0, r1, r2이고 받은 때는 300, 200, 100이다.
const wordsOf = (requests: readonly string[]): OriginInput["words"] => requests.map((request, i) => ({ requestId: `r${i}`, receivedAt: 300 - i * 100, request, quoted: false }));

function gradeOf({ requests, sentence, basis }: Sample): string {
  const verdict = judgeOrigin({ sentence, basis, words: wordsOf(requests) });
  return "refused" in verdict ? verdict.refused : verdict.grade;
}

test("표본마다 판정이 정한 대로다", () => {
  expect(samples.map((sample) => [sample.name, gradeOf(sample)])).toEqual(samples.map(({ name, want }) => [name, want]));
  const placed = samples.filter(({ sources }) => sources !== undefined);
  expect(placed.length).toBeGreaterThan(0);
  expect(placed.map(({ name, sentence, basis, requests }): unknown => [name, judgeOrigin({ sentence, basis, words: wordsOf(requests) })])).toEqual(
    placed.map(({ name, want, sources, said_at }) => [name, { grade: want, sources, saidAt: said_at }]),
  );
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
  // 앞말 둘이 모두 근거면 둘 다 들고, 때는 더 앞말의 것이다.
  expect(judgeOrigin({ sentence: "백업은 일요일에 쉰다.", basis: ["백업은", "일요일에 쉬어"], words: wordsOf(["응 기억해", "백업은", "일요일에 쉬어"]) })).toEqual({ grade: "said", sources: ["r0", "r1", "r2"], saidAt: 100 });
  // 정리한 말도 같은 근거를 적는다.
  expect(judgeOrigin({ sentence: "백업은 일요일에 쉰다.", basis: ["응, 맞아"], words: wordsOf(["고마워", "응, 맞아"]) })).toEqual({ grade: "arranged", sources: ["r0", "r1"], saidAt: 200 });
});

test("인용 표식이 하나라도 있는 말에서 직접 한 말은 정리한 말이다", () => {
  const grade = (request: string) => judgeOrigin({ sentence, basis: [TAUGHT], words: wordsOf([request]) });
  // 짝이 없어도, 조각과 떨어져 있어도 그렇다.
  const quoting = [..."`\"“”'‘’《》〈〉«»「」『』❝❞"].map((mark) => `${TAUGHT}. ${mark} 끝`);
  quoting.push(`> 점검표\n${TAUGHT}`, `${TAUGHT}\n  >>> 점검표`, `${TAUGHT}\n<@1> <@!2> > 점검표`, `${TAUGHT}. 네~~ 네~~`, `${TAUGHT}. the nodes' 점검표`, `${TAUGHT}. 로그의'ok'`);
  expect(quoting.map((request) => [request, grade(request)])).toEqual(quoting.map((request) => [request, { grade: "arranged", sources: ["r0"], saidAt: 300 }]));
  const direct = [`${TAUGHT}\n>=90%`, `${TAUGHT}. a > b`, `${TAUGHT}\n<@1> 부탁해`, `${TAUGHT}. don't`, `${TAUGHT}. don’t`, `네~~ ${TAUGHT}`, `네~~~~ ${TAUGHT}`, `${TAUGHT}~ 네~`];
  expect(direct.map((request) => [request, grade(request)])).toEqual(direct.map((request) => [request, { grade: "said", sources: ["r0"], saidAt: 300 }]));
});

test("표식의 안에만 있으면 거절하고, 닫힌 뒤의 말은 직접 한 말이다. 짝이 없으면 그 뒤가 모두 안이다", () => {
  const told = (request: string) => gradeOf({ name: "", requests: [request], sentence, basis: [TAUGHT], want: "said", let_through: false });
  const pairs = ["``", "``````", '""', "“”", "''", "‘’", "《》", "〈〉", "«»", "「」", "『』", "❝❞", "❛❜", "~~~~"].map((pair) => [pair.slice(0, pair.length / 2), pair.slice(pair.length / 2)] as const);
  for (const [open, close] of pairs) {
    expect([open, told(`${open}${TAUGHT}${close} 봐 줘`), told(`${open}점검표${close} ${TAUGHT}`)]).toEqual([open, "not_own_words", "arranged"]);
    // 물결표 묶음 하나는 늘인 말끝이다.
    expect([open, told(`점검표 ${open} ${TAUGHT}`)]).toEqual([open, open === "~~" ? "said" : "not_own_words"]);
  }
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
  for (const unit of ["《", "«", "《\uFDFA", "~~", "~ ", "\uFDFA", "\"", "'", "`", "「", "*", "a*", "> ", "<@1>", "<@1> ", "\n", " ", "\u200b", ".", "a.", "a-", "?", "응 ", "ㅇㅇ ", "가", "“", "”", "~~ 가", "`a` ", "\n> ", "\n22:00 a: ", "22:00 "]) {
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

test("길게 이어진 결합 문자와 길이가 모두 다른 백틱 묶음도 길이에 비례하는 시간에 가른다", () => {
  const shapes: Readonly<Record<string, (chars: number) => string>> = {
    // 결합 차례가 뒤집힌 글자들은 정규화가 차례를 바꾸느라 길이의 제곱만큼 걸린다.
    stacked: (chars) => "\u0315".repeat(chars / 2) + "\u0300".repeat(chars / 2),
    // 짝이 없는 묶음마다 닫는 묶음을 끝까지 찾으면 묶음의 수만큼 더 걸린다.
    backticks: (chars) => {
      let text = "";
      for (let run = 1; text.length + run < chars; run++) text += "`".repeat(run) + " ";
      return text.padEnd(chars, "a");
    },
  };
  for (const [name, shape] of Object.entries(shapes)) {
    const spent = (chars: number) => {
      const request = shape(chars);
      const words = wordsOf([request, request, request]);
      return Math.min(...Array.from({ length: 15 }, () => {
        const from = performance.now();
        judgeOrigin({ sentence: "가나다", basis: ["가나다"], words });
        return performance.now() - from;
      }));
    };
    spent(32_000);
    const [short, long] = [spent(2_000), spent(32_000)];
    // 비례하면 열여섯 배 안팎이고, 묶음의 수만큼 더 걸리면 예순네 배, 제곱이면 이백 배를 넘는다.
    expect([name, short, long, long < short * 40]).toEqual([name, short, long, true]);
  }
});
