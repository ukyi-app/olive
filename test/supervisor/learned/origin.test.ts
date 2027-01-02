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
  expect(judgeOrigin({ sentence: "백업은 일요일에 쉰다.", basis: ["백업은", "일요일에 쉬어"], words: wordsOf(["백업은", "`cron-x` 말고, 일요일에 쉬어"]) })).toEqual({ grade: "arranged", sources: ["r0", "r1"], saidAt: 200 });
});

// 그 말에 붙은 것이 무엇이든 직접 한 말은 그대로 들어 있다.
const gradesOf = (requests: readonly string[]) => requests.map((request) => [request, gradeOf({ name: "", requests: [request], sentence, basis: [TAUGHT], want: "said", let_through: false })]);

test("직접 친 평범한 글의 꼴을 벗어난 말은 직접 한 말이 들어 있어도 근거가 되지 못한다", () => {
  // 적어 두지 않은 글자. 장식 따옴표는 그림 글자가 아니어야 한다.
  const unlisted = [..."\"“”„«»「」『』《》〈〉‹›<>[]{}【】⟪⟫|\\=\u2013\u2014→•※\u0060\u275B\u275C\u275D\u275E\u275F\u2760\u276E\u276F\u{1F676}\u{1F677}\u{1F678}\u02BB\u02BC´˝№①℃™ℹⓂ²½éṕ\u20E3\n\r\u2028\u2029\u0085"].map((mark) => `${TAUGHT} ${mark} 끝`);
  // 받는 글자도 자리가 어긋나면 아니다.
  const misplaced = ["'점검' 끝", "the nodes' 점검표", "로그의'ok' 끝", "‘점검’ 끝", "don't 끝", "don’t 끝", "٣층", "said'every sunday'and", "지민: 끝", "지민:2층", "error: 끝", "error:점검", "22:00 지민 : 끝", ": 끝", "네~~ 네~~"].map((tail) => `${TAUGHT}. ${tail}`);
  // 이름 하나가 아닌 코드.
  const coded = ["`cron x`", "`크론`", "`0000`", "``cron-x``", "`cron-x``node-x`", "`cron-x", "`a=b`", "`cron-x`:", "`cron-x`:2층"].map((code) => `${code} 말고, ${TAUGHT}`);
  const mixed = [...unlisted, ...misplaced, ...coded];
  expect(gradesOf(mixed)).toEqual(mixed.map((request) => [request, "not_own_words"]));
  const named = ["`cron-x`", "`docs/a_b.md:12`", "`app@v1.2`", "`cron-x`랑 `cron-y`"].map((code) => `${code} 말고, ${TAUGHT}`);
  expect(gradesOf(named)).toEqual(named.map((request) => [request, "arranged"]));
  const direct = [
    ..."., ! ~ % ° · + - * / _ @ # & ^ ; ( ) ₩ $ € … \t ㅋㅋ ！ ５ 漢 🔕 👍🏻 🇰🇷".split(" ").map((mark) => `${TAUGHT}. ${mark} 끝`),
    ...["<@1> <@!1> <@&1> <#1> 부탁해", "https://docs.example/a_b?c&d#e 봐 줘", "192.0.2.1:8080 주소야", "네~~~~", "네~ 네~"].map((tail) => `${TAUGHT}. ${tail}`),
  ];
  expect(gradesOf(direct)).toEqual(direct.map((request) => [request, "said"]));
  const quoted = { ...wordsOf([TAUGHT])[0]!, quoted: true };
  expect(judgeOrigin({ sentence, basis: [TAUGHT], words: [quoted] })).toEqual({ refused: "not_own_words" });
});

test("대화나 로그에 찍힌 시각이 있으면 아니다. 시각을 말한 것만으로는 괜찮다", () => {
  const before = (head: string) => `${head} ${TAUGHT}`;
  const stamped = ["22:00:01", "매일 22:00:00", "2026-12-31 22:00", "2026-12-31T22:00", "**2026-12-31** 22:00", "2026-12-31 **22:00**", "2026. 12. 31. 오후 10:00", "2026년 12월 31일 목요일 22:00", "12월 31일 (목) 오후 10:00", "12/31, 22:00", "20261231 22:00", "20261231 (목) 22:00", "(22:00)", "( 오후 10:00 )", "(10:00 PM)", "22:00 INFO", "22:00Z error", "22:00+09:00 info", "오후 10:00 jimin:hello", "22:00 지민2:ok", "22:00 지민<@1>2:hello", "22:00 팀<#1234>봇1:ok", "<@1> 22:00 info", "22:00<@1>info"].map(before);
  expect(gradesOf(stamped)).toEqual(stamped.map((request) => [request, "not_own_words"]));
  const direct = ["22:00 이후에는 꺼 줘.", "점검은 21:00 - 22:00.", "매일 22:00에 꺼 줘.", "오후 10:00 이후에는 꺼 줘.", "1월 2일부터 꺼 줘.", "12월 31일은 22:00에 꺼 줘.", "10.0.0.1:8080 주소야.", "점검(매일 22:00) 뒤에 꺼 줘."].map(before);
  expect(gradesOf(direct)).toEqual(direct.map((request) => [request, "said"]));
});

test("조각 하나라도 없으면 나머지가 맞아도 거절한다", () => {
  for (const missing of ["백업은 일요일에 쉬어", "", " ", "\u200b", "¤"]) {
    expect([missing, judgeOrigin({ sentence, basis: [TAUGHT, missing], words: wordsOf([TAUGHT]) })]).toEqual([missing, { refused: "basis_not_found" }]);
  }
});

test("긴 말은 글자 수의 경계에서 갈린다", () => {
  const padded = (chars: number) => `${TAUGHT}. `.padEnd(chars, "가");
  expect([padded(300), padded(301), padded(300).normalize("NFD")].map((request) => gradesOf([request])[0]![1])).toEqual(["said", "not_own_words", "said"]);
});

test("2,000자 말 셋과 조각 셋을 50ms 안에 가른다", () => {
  // U+FDFA는 정규화하면 열여덟 자가 된다.
  for (const unit of ["《", "«", "《\uFDFA", "~~", "~ ", "\uFDFA", "\"", "'", "`", "「", "*", "a*", "> ", "<@1>", "<@1> ", "\n", " ", "\u200b", ".", "a.", "a-", "?", "응 ", "ㅇㅇ ", "가", "“", "”", "~~ 가", "`a` ", "\n> ", "\n22:00 a: ", "22:00 ", "( ", "\n(", "\n20261231 (목) ", "1- ", "1-", "1", "1. ", "20261231 (목) ", "1.1".padEnd(300), "(".padEnd(300)]) {
    // 300자까지만 글자와 시각을 본다. 더 길면 글자 수에서 끝난다.
    for (const size of [2_000, 300]) {
      const request = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      const words = wordsOf([request, request, request]);
      // 있는 조각은 끝까지 견주게 하고, 없는 조각은 끝 글자만 달라 모든 자리를 찾게 한다.
      for (const end of ["", "z"]) {
        const basis = [0, 1, 2].map((from) => request.slice(from, from + 300) + end);
        const spent = Math.min(...Array.from({ length: 5 }, () => {
          const from = performance.now();
          judgeOrigin({ sentence: request.slice(0, 200), basis, words });
          return performance.now() - from;
        }));
        expect([unit, size, end, spent, spent < 50]).toEqual([unit, size, end, spent, true]);
      }
    }
  }
});

test("길게 이어진 결합 문자도 길이에 비례하는 시간에 가른다", () => {
  const spent = (chars: number) => {
    // 결합 차례가 뒤집힌 글자들은 정규화가 차례를 바꾸느라 길이의 제곱만큼 걸린다.
    const request = "\u0315".repeat(chars / 2) + "\u0300".repeat(chars / 2);
    const words = wordsOf([request, request, request]);
    return Math.min(...Array.from({ length: 15 }, () => {
      const from = performance.now();
      judgeOrigin({ sentence: "가나다", basis: ["가나다"], words });
      return performance.now() - from;
    }));
  };
  spent(32_000);
  const [short, long] = [spent(2_000), spent(32_000)];
  // 비례하면 열여섯 배 안팎이고, 제곱이면 이백 배를 넘는다.
  expect([short, long, long < short * 40]).toEqual([short, long, true]);
});
