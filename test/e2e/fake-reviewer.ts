// 자체 리뷰 역할 프로그램의 시험 자리. 역할의 차례(src/reviewer/run.ts)는 실제 코드이고, 압축본 받기, 메모리 파일 시스템의 확인, 남은 프로세스의 수만 가짜다.
// 인자는 셋이다: 가짜 Claude Code, 새로 만들 실행 폴더, 묶음 파일.
import { runRole, STEPS } from "../../src/reviewer/run.ts";
import { file, folder, gz, START } from "../author/tar.ts";

const [claudeBin, stateDir, bundleFile] = process.argv.slice(2) as [string, string, string];
const archive = gz([...START, file("README.md", "hello\n"), folder("src"), file("src/x.ts", "하나\n둘\n셋\n")]);
const result = await runRole(
  {
    input: await Bun.stdin.bytes(), bundleFile, claudeBin, stateDir, auth: { method: "subscription", token: process.env.OLIVE_REVIEWER_TOKEN! },
    relayUrl: "http://203.0.113.7:8080", proxy: "http://127.0.0.1:1", signal: new AbortController().signal,
  },
  { ...STEPS, isMemory: () => true, leftover: async () => 0, download: async () => ({ ok: true, bytes: archive }) },
);
await Bun.write(Bun.stdout, JSON.stringify(result));
