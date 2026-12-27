// 진단 프로그램 대신 도는 고정 프로그램(종단 시험용). stdin의 질문 첫 낱말이 동작을 고르고, 받은 질문의 바이트를 작업 폴더에 남긴다.
// 결과의 꼴은 진단 프로그램의 메모와 같다: 요약과, 이름표로 시작하는 항목.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { failureItem } from "../../src/diagnosis/failure.ts";
import { PRIVATE_KEY } from "../secret-scan/plants.ts";

const question = readFileSync(0);
writeFileSync(join(process.cwd(), "received-question.bin"), question);
writeFileSync(join(process.cwd(), "received-credential.txt"), process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "");
const memo = (summary: string, ...items: string[]) =>
  process.stdout.write(JSON.stringify({ role: "diagnosis", outcome: "completed", summary, items: items.map((text) => ({ kind: "finding", text })), refs: [] }));

switch (question.toString("utf8").split(" ")[0]) {
  case "실패":
    process.exitCode = 3;
    break;
  case "한도":
    // 모델이 사용 한도로 답하지 못한 진단. 풀리는 때는 모른다.
    process.stdout.write(JSON.stringify({ role: "diagnosis", outcome: "failed", summary: "관찰: 모델이 답하지 못했다", items: [failureItem({ cause: "usage_limit_reached", opensAt: null })], refs: [] }));
    break;
  case "멈춤":
    setInterval(() => {}, 1_000);
    break;
  case "기다림":
    // 시험이 작업 폴더에 이 파일을 둘 때까지 돈다.
    while (!existsSync(join(process.cwd(), "finish"))) await Bun.sleep(20);
    memo("관찰: 끝까지 돌았다");
    break;
  case "비밀": {
    // 개인 키가 칸 둘에 걸쳐 있어 가릴 자리를 짚지 못하는 메모.
    const [head, ...rest] = PRIVATE_KEY.split("\n");
    memo(`관찰: ${head}`, rest.join("\n"));
    break;
  }
  default:
    memo("관찰: 파드 하나가 다시 떴다", "추정: 메모리 상한", "못 본 것: 지난주 로그");
}
