// 본체 포트 시험의 가짜 실행 파일: 가짜 hc(core 자리)와 가짜 본체 init. 둘 다 시험 임시 폴더에 쓰고 이 bun으로 돈다.
// 가짜 hc는 이 bun을 shebang으로 쓰는 스크립트다(셸은 PWD를 더해 넘긴 환경을 그대로 보여 주지 않는다).
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CREDENTIAL_SOCKET } from "../../src/session/body-port.ts";

export const FAKE_HC = {
  // SIGTERM에 끝난다(기본 동작).
  idle: `#!${process.execPath}\nsetInterval(() => {}, 60_000);\n`,
  // SIGTERM을 무시한다. SIGKILL로만 끝난다.
  stubborn: `#!${process.execPath}\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 60_000);\n`,
  // 곧바로 끝난다.
  quits: `#!${process.execPath}\nprocess.exit(3);\n`,
};

// 가짜 본체 init: 중계 폴더에서 자격 소켓을 찾아 붙어 준비 바이트 하나를 보내고, 닫힐 때까지 읽은 바이트의 SHA-256과 길이만 찍는다(값은 찍지 않는다).
const FAKE_BODY = `
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
const relay = process.argv[2];
let path;
for (let i = 0; i < 1000 && path === undefined; i++) {
  try { for (const d of readdirSync(relay)) if (existsSync(join(relay, d, "${CREDENTIAL_SOCKET}"))) path = join(relay, d, "${CREDENTIAL_SOCKET}"); } catch {}
  if (path === undefined) await Bun.sleep(10);
}
const chunks = [];
await new Promise((resolve) => Bun.connect({ unix: path, socket: { open: (s) => { s.write(new Uint8Array([1])); }, data: (_s, c) => { chunks.push(new Uint8Array(c)); }, close: resolve, error: resolve } }).catch(resolve));
const all = Buffer.concat(chunks);
console.log(JSON.stringify({ sha: createHash("sha256").update(all).digest("hex"), bytes: all.length }));
`;

// root 아래에 가짜 hc(없음이면 만들지 않음)와 가짜 본체 스크립트를 쓴다.
export function installFakes(root: string, hc: keyof typeof FAKE_HC | "missing" = "idle") {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const hcBin = join(bin, "hc");
  if (hc !== "missing") {
    writeFileSync(hcBin, FAKE_HC[hc]);
    chmodSync(hcBin, 0o755);
  }
  const bodyScript = join(root, "body.mjs");
  writeFileSync(bodyScript, FAKE_BODY);
  return { hcBin, bodyScript };
}

// 가짜 본체 하나를 띄운다. 끝나면 찍은 줄을 돌려준다. 시험은 이 핸들로만 그 자식을 끝낸다.
export function spawnFakeBody(bodyScript: string, relayDir: string) {
  const child = Bun.spawn([process.execPath, bodyScript, relayDir], { stdout: "pipe", stderr: "ignore" });
  return {
    pid: child.pid,
    // 끝난 자식에는 보내지 않는다(회수된 번호를 받은 다른 프로세스가 맞지 않는다).
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    },
    result: child.exited.then(async () => JSON.parse(await new Response(child.stdout).text()) as { sha: string; bytes: number }),
  };
}

// /proc/<pid>/stat의 시작 시각(22번째 칸). 없으면 null이다. 같은 pid를 받은 다른 프로세스와 가른다.
export function startOf(pid: number): string | null {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[19]!;
  } catch {
    return null;
  }
}
