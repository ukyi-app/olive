// JUnit 결과 읽기(test/junit.ts)의 시험. test/run.ts와 test/containment-junit.ts가 이 한 규칙으로 읽는지도 본다.
import { expect, test } from "bun:test";
import { readText } from "./files.ts";
import { readJunit } from "./junit.ts";

const doc = (body: string, tests: number) => `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" tests="${tests}">\n${body}\n</testsuites>\n`;
const suite = (body: string) => `<testsuite name="a.test.ts" file="a.test.ts" tests="1">\n${body}\n</testsuite>`;

test("junit: 자식 없는 testcase만 통과이고, skipped·failure·error와 모르는 자식·글자는 통과가 아니다", () => {
  const read = readJunit(
    doc(
      suite(
        [
          '<testcase name="ok" file="a.test.ts" />',
          '<testcase name="ok with comment" file="a.test.ts"><!-- 주석 --></testcase>',
          '<testcase name="skip" file="a.test.ts"><skipped /></testcase>',
          '<testcase name="fail" file="a.test.ts"><failure type="AssertionError" /></testcase>',
          '<testcase name="flaky" file="a.test.ts"><flaky /></testcase>',
          '<testcase name="text" file="a.test.ts">무엇</testcase>',
        ].join("\n"),
      ),
      6,
    ),
  );
  if (!read.ok) throw new Error(read.problem);
  expect(read.shape).toEqual([]);
  expect(read.cases.map((row) => [row.name, row.status])).toEqual([
    ["ok", "passed"],
    ["ok with comment", "passed"],
    ["skip", "skipped"],
    ["fail", "failure"],
    ["flaky", "모르는 자식 <flaky>"],
    ["text", "모르는 글자"],
  ]);
});

test("junit: 속성의 엔티티를 풀고, 중첩 testsuite는 읽고 properties 안은 세지 않는다", () => {
  const read = readJunit(
    doc(
      suite(
        [
          '<properties><property name="ci" value="1" /><testcase name="hidden" file="a.test.ts" /></properties>',
          '<testsuite name="describe"><testcase name="a &gt; b &amp; &quot;c&quot;" file="a.test.ts" /></testsuite>',
        ].join("\n"),
      ),
      1,
    ),
  );
  if (!read.ok) throw new Error(read.problem);
  expect(read.shape).toEqual([]);
  expect(read.cases).toEqual([{ name: 'a > b & "c"', file: "a.test.ts", status: "passed" }]);
});

test("junit: 모르는 요소·글자와 맨 위 합계의 어긋남은 형식 문제다", () => {
  const read = readJunit(doc(suite('<testcase name="ok" file="a.test.ts" />\n<system-out>x</system-out>\n남은 글'), 2));
  if (!read.ok) throw new Error(read.problem);
  expect(read.shape).toEqual([
    "testsuite 안에 모르는 요소 <system-out>가 있다",
    'testsuite 안에 글자가 있다: "남은 글"',
    '맨 위 합계(tests="2")와 해석한 testcase 수(1)가 다르다',
  ]);
});

test("junit: 문서형 선언, 잘 짜이지 않은 문서, testsuites가 아닌 맨 위 요소는 읽지 않는다", () => {
  expect(readJunit('<!DOCTYPE x>\n<testsuites tests="0"></testsuites>')).toEqual({ ok: false, problem: "결과에 문서형 선언(<!DOCTYPE)이 있다. Bun의 JUnit 형식이 아니다." });
  const broken = readJunit('<testsuites tests="1"><testcase name="a" file="a.test.ts">');
  expect(broken.ok).toBe(false);
  if (!broken.ok) expect(broken.problem.startsWith("결과를 XML 문서로 해석하지 못했다: ")).toBe(true);
  expect(readJunit('<testsuite tests="0"></testsuite>')).toEqual({ ok: false, problem: "맨 위 요소가 <testsuites>가 아니라 <testsuite>다." });
});

// 두 확인이 다른 규칙으로 읽으면 한쪽만 모르는 상태의 시험을 통과로 센다(README "시험"의 skip·todo 실패).
test("junit: test/run.ts와 test/containment-junit.ts는 JUnit 결과를 junit.ts의 readJunit으로만 읽는다", async () => {
  for (const file of ["test/run.ts", "test/containment-junit.ts"]) {
    const source = await readText(file);
    expect(source, file).toContain('import { readJunit } from "./junit.ts";');
    expect(/<testcase|XML\.parse|matchAll\(/.test(source), file).toBe(false);
  }
});
