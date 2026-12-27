// 검증 명령의 표. 저장소(GitHub의 숫자 ID)와 명령의 ID로만 고른다. 부탁이나 모델의 글에서 온 argv, 경로, 환경변수가 들어올 자리는 없다.
import { basename } from "node:path";
import { digestOf } from "../contract/v1/index.ts";
import { TARGETS } from "./request.ts";
import { type SandboxCommand, sandboxArgv } from "./sandbox.ts";

export interface CommandTable {
  // 모르는 저장소나 모르는 ID면 null이다.
  find(repository: number, id: string): SandboxCommand | null;
  // 표와 샌드박스 인자의 digest. 손으로 올리는 번호가 아니라서, 명령이나 격리를 바꾸고 판을 그대로 두는 일이 없다.
  readonly revision: string;
}

export function commandTable(rows: readonly (readonly [repository: number, id: string, command: SandboxCommand])[]): CommandTable {
  const commands = new Map(rows.map(([repository, id, command]) => [`${repository}/${id}`, command]));
  return {
    find: (repository, id) => commands.get(`${repository}/${id}`) ?? null,
    revision: digestOf(rows.map(([repository, id, command]) => ({ repository, id, command, sandbox: sandboxArgv("", command) }))),
  };
}

// 대상 저장소가 자기 Dockerfile에서 쓰는 판이다. 올리브의 .bun-version과 따로 움직인다. 해시는 oven/bun:1.4.5-slim 이미지의 실행 파일(linux x64)이다.
const BUN = { path: "/opt/verifier/bun-1.4.5/bun", sha256: "f05d28a3862f4b84395c7fa32480b835dd47482e80b7e7a49a115227f0c06083" };

// 사람과 리뷰어에게 보이는 명령의 이름. 실행 파일의 폴더는 뺀다.
export const commandText = ({ argv: [program = "", ...rest] }: SandboxCommand): string => [basename(program), ...rest].join(" ");

const SMOKE = TARGETS["homelab-smoke"];

export const COMMANDS: CommandTable = commandTable([
  // 저장소의 package.json과 Dockerfile의 test 단계가 돌리는 시험. 설치한 패키지 없이 돈다.
  [SMOKE.id, SMOKE.command, {
    argv: [BUN.path, "test"], cwd: ".", timeoutMs: 120_000, outputBytes: 1024 * 1024, scratchBytes: 64 * 1024 * 1024,
    env: { NO_COLOR: "1", DO_NOT_TRACK: "1" }, toolchain: BUN,
  }],
]);
