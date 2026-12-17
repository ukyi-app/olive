// 본체 init 시험의 가짜 Claude: 시험 임시 폴더에 쓰는 스크립트이고 이 bun을 shebang으로 쓴다.
// 뜨면 한 줄 JSON(PTY 여부, pid, 받은 자격 환경의 SHA-256, 환경 이름, argv, 작업 폴더)을 찍는다. 자격 값은 찍지 않는다.
// 그 뒤 표준 입력의 줄마다 "got:<줄>"을 찍는다. osc는 첫 줄 뒤 가짜 hc가 idle로 읽는 바이트(FAKE_IDLE_OSC)를 낸다.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CREDENTIAL_ENV } from "../../src/body/config.ts";
import { FAKE_IDLE_OSC } from "../session/fake-body.ts";

export type FakeClaude = "idle" | "osc" | "stubborn" | "quits";

const script = (mode: FakeClaude) => `#!${process.execPath}
import { createHash } from "node:crypto";
${mode === "stubborn" ? 'process.on("SIGTERM", () => {});' : ""}
const token = process.env.${CREDENTIAL_ENV} ?? "";
const facts = { ready: true, tty: process.stdin.isTTY === true, pid: process.pid, sha: createHash("sha256").update(token).digest("hex"), keys: Object.keys(process.env).sort(), argv: process.argv.slice(2), cwd: process.cwd() };
process.stdout.write(JSON.stringify(facts) + "\\n");
${mode === "osc" ? `process.stdout.write(${JSON.stringify(FAKE_IDLE_OSC)});` : ""}
${mode === "quits" ? "process.exit(5);" : 'for await (const line of console) process.stdout.write("got:" + line + "\\n");'}
`;

export function installFakeClaude(root: string, mode: FakeClaude): string {
  const path = join(root, `claude-${mode}`);
  writeFileSync(path, script(mode));
  chmodSync(path, 0o755);
  return path;
}

export interface Facts {
  readonly ready: true;
  readonly tty: boolean;
  readonly pid: number;
  readonly sha: string;
  readonly keys: string[];
  readonly argv: string[];
  readonly cwd: string;
}

// 중계로 받은 화면에서 가짜 Claude의 첫 줄을 꺼낸다. 아직 없으면 null이다.
export function factsIn(screen: string): Facts | null {
  const line = /\{"ready":true.*?\}(?=\r?\n)/.exec(screen)?.[0];
  return line === undefined ? null : (JSON.parse(line) as Facts);
}
