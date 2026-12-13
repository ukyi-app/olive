// Bun JUnit 결과(bun test --reporter=junit)를 XML 문서로 읽는 한 규칙. test/run.ts의 판정(test/run-count.ts, 파일마다 실행된 시험 수)과
// test/containment-junit.ts(격리 사례의 이름)가 함께 쓴다. 두 곳이 다른 규칙으로 읽으면 한쪽만 건너뛴 시험을 통과로 센다.
import { XML } from "bun";

// Bun이 testcase 아래에 쓰는 상태 요소. 이 밖의 자식은 모르는 상태로 보고 통과로 치지 않는다.
const STATUSES = new Set(["skipped", "failure", "error"]);

// status는 자식이 없으면 "passed", 아니면 자식의 표시를 +로 이은 것이다(skipped·failure·error, 모르는 자식은 "모르는 자식 <이름>").
export type JunitCase = { readonly name: string; readonly file: string; readonly status: string };
// shape: 형식 문제(모르는 요소·글자·처리 명령, 맨 위 합계와 testcase 수의 어긋남). 하나라도 있으면 읽은 결과를 믿지 않는다.
export type JunitRead = { readonly ok: true; readonly cases: JunitCase[]; readonly shape: string[] } | { readonly ok: false; readonly problem: string };

const isNode = (child: unknown): child is XML.Node => typeof child === "object" && child !== null && "name" in child;
const isComment = (child: unknown) => typeof child === "object" && child !== null && "comment" in child;

export function readJunit(xml: string): JunitRead {
  // 문서형 선언은 엔티티와 속성 기본값으로 이름을 바꿀 수 있고 Bun은 쓰지 않으므로 받지 않는다.
  if (/<!DOCTYPE/i.test(xml)) return { ok: false, problem: "결과에 문서형 선언(<!DOCTYPE)이 있다. Bun의 JUnit 형식이 아니다." };
  let root: XML.Node;
  try {
    // Bun.XML은 잘 짜인(well-formed) 문서만 받는다: 닫히지 않은 요소, 선언 없는 엔티티, 빈 문서는 예외다.
    root = XML.parse(xml, { compact: false });
  } catch (error) {
    return { ok: false, problem: `결과를 XML 문서로 해석하지 못했다: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (root.name !== "testsuites") return { ok: false, problem: `맨 위 요소가 <testsuites>가 아니라 <${root.name}>다.` };

  const cases: JunitCase[] = [];
  const shape: string[] = [];

  // 주석은 요소가 아니므로 건너뛴다. 공백 아닌 글자, 처리 명령, 모르는 요소는 형식 문제다.
  // <properties>는 사례의 상태와 무관한 메타데이터라 그 안을 보지 않고 건너뛴다(안에 testcase가 있어도 세지 않는다).
  // Bun은 CI 환경 변수(GITHUB_RUN_ID·GITHUB_SHA 등)가 있으면 파일 testsuite 아래에 이것을 쓴다.
  const walkSuite = (node: XML.Node, where: string) => {
    for (const child of node.children) {
      if (typeof child === "string") {
        if (child.trim() !== "") shape.push(`${where} 안에 글자가 있다: ${JSON.stringify(child.trim().slice(0, 60))}`);
      } else if (isComment(child)) {
        continue;
      } else if (isNode(child) && child.name === "properties") {
        continue;
      } else if (!isNode(child)) {
        shape.push(`${where} 안에 처리 명령이 있다`);
      } else if (child.name === "testsuite") {
        walkSuite(child, "testsuite");
      } else if (child.name === "testcase") {
        cases.push(readCase(child));
      } else {
        shape.push(`${where} 안에 모르는 요소 <${child.name}>가 있다`);
      }
    }
  };

  // 자식 요소가 없으면 통과다. skipped·failure·error와 그 밖의 자식(글자 포함)은 모두 통과가 아니다.
  const readCase = (node: XML.Node): JunitCase => {
    const marks: string[] = [];
    for (const child of node.children) {
      if (typeof child === "string") {
        if (child.trim() !== "") marks.push("모르는 글자");
      } else if (isComment(child)) {
        continue;
      } else if (!isNode(child)) {
        marks.push("모르는 처리 명령");
      } else {
        marks.push(STATUSES.has(child.name) ? child.name : `모르는 자식 <${child.name}>`);
      }
    }
    return { name: node.attributes.name ?? "", file: node.attributes.file ?? "", status: marks.length === 0 ? "passed" : marks.join("+") };
  };

  walkSuite(root, "testsuites");
  // 해석이 testcase를 놓치면 맨 위 합계와 어긋나 여기서 걸린다.
  const declared = root.attributes.tests ?? "";
  if (!/^\d+$/.test(declared) || Number(declared) !== cases.length) {
    shape.push(`맨 위 합계(tests="${declared}")와 해석한 testcase 수(${cases.length})가 다르다`);
  }
  return { ok: true, cases, shape };
}
