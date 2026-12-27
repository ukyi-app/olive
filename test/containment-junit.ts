// containment 검사(.github/workflows/containment.yaml)의 성공 증거. 시험 파일이 아니라 시험 결과를 읽는 확인이다.
//   bun test/containment-junit.ts <junit.xml>
// 실제 프로세스 사례는 bwrap·python3·nsenter가 없으면 등록되지 않은 채 다른 사례만으로 통과할 수 있다.
// 그래서 bun의 종료 코드만 믿지 않고, JUnit 결과를 XML 문서로 해석해(junit.ts) "실제 프로세스" 사례 중 통과한 것의
// 이름 집합이 파일마다 아래 EXPECTED와 정확히 같은지 본다. 수만 맞추는 교체(한 사례가 필터 밖으로 빠지고 다른 사례가
// 더해짐)도 이름으로 걸린다.
import { existsSync, readFileSync } from "node:fs";
import { readJunit } from "./junit.ts";

// 함정: 아래 파일의 실제 프로세스 사례를 더하거나 빼거나 이름을 바꾸면 같은 변경에서 그 파일의 목록을 고친다
// (README "실행기 시험의 실제 프로세스"). 목록의 길이가 기대 수다. 문자열은 시험 이름 그대로다.
// 파일을 더하면 workflow의 실행 줄에도 더한다. 더하지 않으면 그 이름들이 빠진 것으로 걸린다.
const EXECUTOR: readonly string[] = [
  "실제 프로세스: harness는 bwrap의 표식이 없으면 실제 신호 없이 거부하고 끝난다(밖에서 직접 띄운 경우의 확인)",
  "실제 프로세스 background: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 setsid: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 doublefork: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 envclear: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 termignore: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 nohup: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 stdoutholder: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 forkrace: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 latespawn: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 nondumpable: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 zombieleader: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 role-leave-descendant: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 role-hold-stdout: 남은 후손이 있다가 정리 뒤 0개로 확인되고, 정리 중의 늦은 띄우기는 거부된다",
  "실제 프로세스 foreign: 공간 밖에서 합류한 프로세스가 보이면 전체 신호를 보내지 않아 후손이 살아남고 0도 말하지 않는다",
  "실제 프로세스 pidhop: 검사에 안 잡혀도 kill(-1)이 끝낸다(파일 증인)",
  "실제 프로세스 tighthop: 검사에 안 잡혀도 kill(-1)이 끝낸다(파일 증인)",
  "실제 프로세스: stdout을 쥔 후손이 있어도 역할 프로그램의 끝을 기다리다 멈추지 않는다(결과를 읽는다)",
  "실제 프로세스 hang: 끝나지 않는(TERM을 무시하는) 역할 프로그램도 중단 뒤 0개로 확인된다",
  "실제 프로세스 role-ignore-term: 끝나지 않는(TERM을 무시하는) 역할 프로그램도 중단 뒤 0개로 확인된다",
  "실제 프로세스 clean: 남은 것이 없으면 유예를 기다리지 않는다",
  "실제 프로세스: 실행기가 PID 1이어도 후손을 끝내고, 회수되지 않은 좀비는 세지 않는다",
  "실제 프로세스: 이미 취소된 실행과 없는 실행 파일은 띄우지 않고, 띄운 직후의 취소도 0개로 끝난다",
  "실제 프로세스 대리 setsid: PID 1 대리가 띄운 역할의 후손이 있다가 끝내기 뒤 대리가 남은 수 0을 답하고 독립 계수도 0이다",
  "실제 프로세스 대리 doublefork: PID 1 대리가 띄운 역할의 후손이 있다가 끝내기 뒤 대리가 남은 수 0을 답하고 독립 계수도 0이다",
  "실제 프로세스 대리 termignore: PID 1 대리가 띄운 역할의 후손이 있다가 끝내기 뒤 대리가 남은 수 0을 답하고 독립 계수도 0이다",
  "실제 프로세스 대리 signals: 자식이 PID 1 대리에게 KILL·TERM·INT·HUP을 보내도 대리가 살아 끝내기·세기에 답한다",
  "실제 프로세스 대리 linkdrop: 링크가 끊기면 대리가 link_closed 코드로 끝나고, TERM을 무시하던 후손도 함께 끝난다(파일 증인)",
  "실제 프로세스 대리 nondumpable: 대리가 뜬 뒤에는 같은 uid의 자식이 /proc/1/environ·/proc/1/root를 읽지 못한다(뜨기 전에는 읽었다)",
  "실제 프로세스 대리 cleanfiles: 실제 역할이 작업 공간에 쓴 파일을 끝내기·세기(0) 뒤 링크 clean이 모두 지워 left 0을 답하고, 대리와 따로 본 폴더도 비었다",
  "실제 프로세스 대리 seal: 대리가 띄운 자식은 IPC·키링·확장 속성·io_uring과 PID 1의 자원 한도·CPU·nice를 모두 거절받고, 32비트·x32 부름으로도 돌아가지 못한다(대리가 뜨기 전에는 됐다)",
  "실제 프로세스 대리 sealkill: 막은 호출을 쓰면 죽는 필터로도 Bun 대리와 Bun 역할 프로그램이 끝까지 돌고, 막은 호출을 쓴 자식은 SIGSYS로 끝난다",
  "실제 프로세스 대리 묶음: 컴파일한 대리가 필터 아래 PID 1로 돌면서 역할이 /tmp에 남긴 묶음 파일을 실제 제어에 올리고, 링크·파이프·남은 프로세스는 까닭으로 답하고, 실행마다 비운다",
  "실제 프로세스 필터 거절: 새 권한 금지가 꺼진 자식에서 커널이 필터를 거절하면 걸리지 않았다고 답하고 필터 수도 그대로다",
  "실제 프로세스 회복: 제어 진입점은 세대 표식이 요청 때와 같으면 닫지 않고 94로 끝나고, 표식이 바뀐 뒤 다시 띄우면 요청의 실행을 남은 0으로 닫고 요청을 지운다",
];
const AUTHOR: readonly string[] = [
  "실제 프로세스 검증 샌드박스 종료 코드: 0과 1이 그대로 오고 명령은 정한 작업 폴더에서 돈다",
  "실제 프로세스 검증 샌드박스 네트워크: lo 밖의 장치가 없고 호스트의 TCP에 닿지 못한다",
  "실제 프로세스 검증 샌드박스 쓰기: 소스·뿌리·/dev에는 쓰지 못하고 /scratch에는 상한까지만 쓴다",
  "실제 프로세스 검증 샌드박스 남은 자식: 배경 자식을 두고 끝나거나 시간이 다 되면 그 자식도 없다",
  "실제 프로세스 검증 샌드박스 준비 중 취소: 어느 때에 취소해도 명령이 남지 않는다",
  "실제 프로세스 검증 샌드박스 환경: 고정한 이름과 명령의 이름뿐이고 부모의 값이 없다",
  "실제 프로세스 검증 샌드박스 멈추기: 출력 초과는 output_limit, 실행 중 취소는 aborted다",
  "실제 프로세스 검증 샌드박스 작업 폴더: 소스에 없는 폴더면 sandbox_unavailable이다",
  "실제 프로세스 검증 샌드박스 상태 통로: 명령은 fd 3과 4를 받지 못해 판정을 바꾸지 못한다",
];
export const EXPECTED: readonly { readonly file: string; readonly name: string }[] = [
  ...EXECUTOR.map((name) => ({ file: "test/executor/containment.test.ts", name })),
  ...AUTHOR.map((name) => ({ file: "test/author/sandbox.test.ts", name })),
];
const PREFIX = "실제 프로세스";
// 도구 하나가 없을 때 조용히 빠지는 사례다(nsenter → foreign, 나머지는 python3). 빠졌을 때 원인을 함께 찍는다.
const CONDITIONAL = ["nondumpable", "zombieleader", "tighthop", "foreign", "대리 seal", "대리 sealkill"];

function stop(problems: string[]): never {
  for (const problem of problems) console.error(`격리 사례 확인 실패: ${problem}`);
  process.exit(1);
}

// 시험(test/junit.test.ts)이 EXPECTED를 가져가도 검사는 돌지 않는다. 직접 띄웠을 때만 돈다.
if (import.meta.main) main();

function main(): void {
  const expected = new Map(EXPECTED.map(({ file, name }) => [name, file]));
  if (expected.size !== EXPECTED.length || EXPECTED.some(({ name }) => !name.startsWith(PREFIX))) {
    stop(["EXPECTED에 같은 이름이 있거나 접두가 다른 이름이 있다."]);
  }
  if (process.argv.length !== 3) stop(["JUnit 결과 파일 경로 하나만 받는다."]);
  const path = process.argv[2]!;
  if (!existsSync(path)) stop([`결과 파일이 없다(${path}). bun test가 시험을 하나도 돌리지 않았거나 시작하지 못했다.`]);
  const xml = readFileSync(path, "utf8");

  // 읽는 규칙(문서형 선언·XML 해석·모르는 요소와 자식·맨 위 합계)은 test/run.ts와 같은 junit.ts 하나다.
  const read = readJunit(xml);
  if (!read.ok) stop([read.problem]);
  const rows = read.cases;
  const shape = read.shape;

  const target = rows.filter((row) => row.name.startsWith(PREFIX));
  console.log(`결과 파일: ${path}, testcase ${rows.length}개(실제 프로세스 ${target.length}개, 그 밖 ${rows.length - target.length}개)`);
  for (const row of target) console.log(`  [${row.status}] ${row.name}`);

  // 형식 문제가 있어도 이름 판정까지 찍어 무엇이 빠졌는지 함께 보인다.
  const problems = shape.map((problem) => `형식: ${problem}(Bun의 JUnit 형식을 다시 확인한다)`);
  const seen = new Map<string, number>();
  for (const row of target) seen.set(row.name, (seen.get(row.name) ?? 0) + 1);
  for (const row of target) {
    if (row.status !== "passed") problems.push(`통과하지 않음(${row.status}): ${row.name}`);
    const home = expected.get(row.name);
    if (home === undefined) problems.push(`기대 목록에 없는 이름(${row.file}): ${row.name}`);
    else if (row.file !== home) problems.push(`${home} 밖의 사례(${row.file}): ${row.name}`);
  }
  for (const [name, count] of seen) if (count > 1) problems.push(`같은 이름이 ${count}번 기록됐다: ${name}`);
  const passed = new Set(target.filter((row) => row.status === "passed").map((row) => row.name));
  for (const { name } of EXPECTED) {
    if (passed.has(name)) continue;
    const tool = CONDITIONAL.some((scenario) => name.startsWith(`${PREFIX} ${scenario}:`)) ? " (python3·nsenter 확인)" : "";
    problems.push(`빠진 이름(통과 기록 없음): ${name}${tool}`);
  }

  const ok = EXPECTED.filter(({ name }) => passed.has(name)).length;
  console.log(`통과 ${ok}/${EXPECTED.length}`);
  if (problems.length > 0) stop(problems);
  console.log(`격리 사례 확인: 기대한 이름 ${EXPECTED.length}개가 한 번씩 통과, 그 밖의 실제 프로세스 사례와 skip·todo·failure·error 0`);
}
