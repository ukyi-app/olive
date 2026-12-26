// JUnit 결과 읽기(test/junit.ts)의 시험. 두 소비자(test/run.ts의 판정 run-count.ts, test/containment-junit.ts)가 읽은 결과의
// 형식 문제와 모르는 상태를 실패로 내는지도 본다.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { root } from "./files.ts";
import { EXPECTED } from "./containment-junit.ts";
import { readJunit } from "./junit.ts";
import { countRun } from "./run-count.ts";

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

// 두 소비자가 읽은 결과의 형식 문제나 모르는 상태를 버리면 바뀐 형식이나 건너뛴 시험을 통과로 센다(README "시험"의 skip·todo 실패).
const OK_CASE = '<testcase name="ok" file="a.test.ts" />';
const FLAKY_CASE = '<testcase name="flaky" file="a.test.ts"><flaky /></testcase>';

test("run-count: 형식 문제·모르는 상태·시험 0개 파일은 거절하고, 통과만 있으면 그 수를 센다", () => {
  expect(countRun(doc(suite(OK_CASE), 1), ["a.test.ts"])).toEqual({ ok: true, total: 1 });
  const cases = [
    [doc(suite(OK_CASE), 2), ["a.test.ts"], 'tests="2"'],
    [doc(suite(`${OK_CASE}\n${FLAKY_CASE}`), 2), ["a.test.ts"], "[모르는 자식 <flaky>] a.test.ts: flaky"],
    [doc(suite(OK_CASE), 1), ["a.test.ts", "b.test.ts"], "실행된 시험이 0개인 파일: b.test.ts"],
  ] as const;
  for (const [xml, discovered, reason] of cases) {
    const counted = countRun(xml, discovered);
    expect(counted.ok, reason).toBe(false);
    if (!counted.ok) expect(counted.problem, reason).toContain(reason);
  }
});

// containment-junit.ts는 인자로 받은 결과 파일을 읽고 끝나는 스크립트라 실제로 띄워 종료 코드와 사유 줄을 본다.
async function containmentCheck(xml: string): Promise<{ code: number; lines: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "olive-junit-"));
  try {
    const path = join(dir, "junit.xml");
    writeFileSync(path, xml);
    const child = Bun.spawn([process.execPath, join(root, "test/containment-junit.ts"), path], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { code, lines: stderr.split("\n") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 기대 이름이 모두 한 번씩 통과한 결과를 대조군으로 두고 합계나 자식 하나만 바꾼다. 실패 사유 줄 전체를 견줘
// 그 바꿈 하나의 사유만 나오는지 본다(다른 위반에 묻어 통과하지 않게).
test("containment-junit: 기대 이름이 모두 통과하면 0, 맨 위 합계만 어긋나거나 자식 하나만 모르면 그 사유만으로 1로 끝난다", async () => {
  type Case = (typeof EXPECTED)[number];
  const real = ({ file, name }: Case, body = "") => `<testcase name="${name}" file="${file}">${body}</testcase>`;
  // 사유의 차례는 계약이 아니라 정렬해 견준다.
  const failures = (lines: string[]) => lines.filter((line) => line.startsWith("격리 사례 확인 실패: ")).sort();
  const all = EXPECTED.map((row) => real(row)).join("\n");

  const control = await containmentCheck(doc(suite(all), EXPECTED.length));
  expect(failures(control.lines)).toEqual([]);
  expect(control.code).toBe(0);

  const shape = await containmentCheck(doc(suite(all), EXPECTED.length + 1));
  expect(failures(shape.lines)).toEqual([
    `격리 사례 확인 실패: 형식: 맨 위 합계(tests="${EXPECTED.length + 1}")와 해석한 testcase 수(${EXPECTED.length})가 다르다(Bun의 JUnit 형식을 다시 확인한다)`,
  ]);
  expect(shape.code).toBe(1);

  const [first, ...rest] = EXPECTED;
  const unknown = await containmentCheck(doc(suite([real(first!, "<flaky />"), ...rest.map((row) => real(row))].join("\n")), EXPECTED.length));
  expect(failures(unknown.lines)).toEqual(
    [`격리 사례 확인 실패: 통과하지 않음(모르는 자식 <flaky>): ${first!.name}`, `격리 사례 확인 실패: 빠진 이름(통과 기록 없음): ${first!.name}`].sort(),
  );
  expect(unknown.code).toBe(1);

  // 파일마다의 마지막 이름이 빠지면 걸린다. 한 파일이 통째로 돌지 않은 것도 이 사유로 드러난다.
  const files = [...new Set(EXPECTED.map((row) => row.file))];
  expect(files).toEqual(["test/executor/containment.test.ts", "test/author/sandbox.test.ts"]);
  for (const file of files) {
    const gone = EXPECTED.findLast((row) => row.file === file)!;
    const missing = await containmentCheck(doc(suite(EXPECTED.filter((row) => row !== gone).map((row) => real(row)).join("\n")), EXPECTED.length - 1));
    expect(failures(missing.lines)).toEqual([`격리 사례 확인 실패: 빠진 이름(통과 기록 없음): ${gone.name}`]);
    expect(missing.code).toBe(1);
  }
  // 이름이 맞아도 다른 파일의 사례면 그 파일의 증거가 아니다.
  const moved = await containmentCheck(doc(suite([real({ file: files[1]!, name: first!.name }), ...rest.map((row) => real(row))].join("\n")), EXPECTED.length));
  expect(failures(moved.lines)).toEqual([`격리 사례 확인 실패: ${files[0]} 밖의 사례(${files[1]}): ${first!.name}`]);
  expect(moved.code).toBe(1);
});
