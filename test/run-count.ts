// test/run.ts의 판정: bun test가 낸 JUnit 결과와 발견한 시험 파일 목록에서, 파일마다 실행되어 통과한 시험이 하나 이상인지 본다.
// run.ts는 시험을 띄우는 스크립트라 import하면 돈다. 판정만 여기 두어 test/junit.test.ts가 직접 부른다.
import { readJunit } from "./junit.ts";

export type RunCount = { readonly ok: true; readonly total: number } | { readonly ok: false; readonly problem: string };

export function countRun(xml: string, discovered: readonly string[]): RunCount {
  // 결과는 test/containment-junit.ts와 같은 규칙(junit.ts)으로 XML 문서로 읽는다. 형식 문제(모르는 요소·글자, 맨 위 합계와 testcase 수의
  // 어긋남)가 하나라도 있으면 Bun의 결과 형식이 바뀐 것이라 세지 않고 멈춘다.
  const read = readJunit(xml);
  if (!read.ok) return { ok: false, problem: read.problem };
  if (read.shape.length > 0) return { ok: false, problem: `${read.shape.join("; ")}. Bun의 JUnit 형식을 다시 확인한다.` };

  // 자식이 없는 testcase만 실행되어 통과한 시험으로 센다. skipped(skip·todo)·failure·error와 모르는 자식·글자가 있으면 세지 않는다.
  const ran = new Map<string, number>(discovered.map((path) => [path, 0]));
  const notRun: string[] = [];
  for (const testcase of read.cases) {
    if (!ran.has(testcase.file)) {
      return { ok: false, problem: `발견하지 못한 파일의 시험이 결과에 있다: ${testcase.file === "" ? "(file 속성 없음)" : testcase.file}` };
    }
    if (testcase.status === "passed") ran.set(testcase.file, ran.get(testcase.file)! + 1);
    else notRun.push(`[${testcase.status}] ${testcase.file}: ${testcase.name}`);
  }

  const total = [...ran.values()].reduce((a, b) => a + b, 0);
  if (total === 0) return { ok: false, problem: "실행된 시험이 0개다." };
  const empty = [...ran].filter(([, count]) => count === 0).map(([path]) => path);
  if (empty.length > 0) return { ok: false, problem: `실행된 시험이 0개인 파일: ${empty.join(", ")}` };
  if (notRun.length > 0) {
    return { ok: false, problem: `실행되지 않았거나 통과로 읽을 수 없는 시험(skip·todo·모르는 상태)이 ${notRun.length}개 있다: ${notRun.join(", ")}` };
  }
  return { ok: true, total };
}
