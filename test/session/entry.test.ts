// 세션 실행기 진입점(src/main/session-executor.ts)을 실제 프로세스로 띄워 저장소 ID 기록 줄(README "저장소 ID 기록 줄")을 본다.
// 진입점의 세대 표식 경로(GENERATION_TARGET)는 init 컨테이너가 붙이는 고정 경로라 시험 호스트에 없다. 그래서 재료가 다 있으면 저장소를 연 뒤
// 세대 판단에서 70으로 끝난다. 기대 꼴은 README의 꼴이고 값은 저장소 폴더의 storage-id 파일에서 읽는다.
import { afterAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENERATION_TARGET } from "../../src/main/agent-install.ts";
import { SESSION_ENV } from "../../src/session/config.ts";
import { SESSION_EXIT } from "../../src/session/runtime.ts";
import { root } from "../files.ts";
import { makePki, SUPERVISOR_DNS, SUPERVISOR_URI } from "../transport/certs.ts";
import { POD_UID } from "../executor/support.ts";

const accepted = { count: 0 };
const supervisor = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    open: () => {
      accepted.count++;
    },
    data: () => {},
  },
});
afterAll(() => supervisor.stop(true));

test("세션 실행기 진입점: 저장소를 연 직후 감독에 붙기 전에 store_opened storage=<저장소 ID> 한 줄을 남기고, 뒤 단계(세대 판단)에서 멈춰도 남으며 키 재료는 기록에 없다", async () => {
  // 전제: 이 경로가 있으면 기동이 세대 판단을 지나 감독에 붙으려 한다. 이 시험이 보는 차례가 아니다.
  expect(existsSync(GENERATION_TARGET)).toBe(false);
  const base = mkdtempSync(join(tmpdir(), "olive-session-entry-"));
  // 이 폴더에는 시험이 만든 개인 키 PEM이 들어 있다. 실패해도 남기지 않는다.
  try {
    for (const sub of ["tls", "trust"]) mkdirSync(join(base, sub));
    const env: Record<(typeof SESSION_ENV)[number], string> = {
      OLIVE_INSTANCE: "session",
      OLIVE_POLICY_REVISION: "policy-r1",
      OLIVE_PROFILE_REVISION: "session-profile-r1",
      OLIVE_SUPERVISOR_ADDR: `127.0.0.1:${supervisor.port}`,
      OLIVE_SUPERVISOR_SERVER_NAME: SUPERVISOR_DNS,
      OLIVE_SUPERVISOR_URI: SUPERVISOR_URI,
      OLIVE_STORE_DIR: join(base, "store"),
      OLIVE_TLS_DIR: join(base, "tls"),
      OLIVE_TRUST_DIR: join(base, "trust"),
      OLIVE_SIGNING_KEY_FILE: join(base, "signing.pem"),
      OLIVE_POD_UID: POD_UID,
    };
    const pki = makePki();
    const leaf = pki.executor();
    const signingPem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    writeFileSync(env.OLIVE_SIGNING_KEY_FILE, signingPem);
    writeFileSync(join(env.OLIVE_TRUST_DIR, "supervisor-signing.pub"), generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString());
    writeFileSync(join(env.OLIVE_TRUST_DIR, "ca-bundle.pem"), pki.ca.pem);
    writeFileSync(join(env.OLIVE_TLS_DIR, "tls.crt"), leaf.pem);
    writeFileSync(join(env.OLIVE_TLS_DIR, "tls.key"), leaf.keyPem);

    const result = Bun.spawnSync([process.execPath, "src/main/session-executor.ts"], { cwd: root, env: { PATH: process.env.PATH ?? "", ...env }, timeout: 10_000 });
    const stderr = result.stderr.toString();
    const id = readFileSync(join(env.OLIVE_STORE_DIR, "storage-id"), "utf8").trim();
    expect([result.exitCode, stderr.split("\n").filter((line) => line.includes("store_opened"))]).toEqual([
      SESSION_EXIT.generation,
      [`olive session-executor: store_opened storage=${id}`],
    ]);
    // 줄은 저장소를 연 단계의 것이고 멈춘 단계(generation)의 기록보다 앞선다.
    const lines = stderr.split("\n");
    expect(lines.findIndex((line) => line.includes("store_opened"))).toBeLessThan(lines.findIndex((line) => line.includes("기동 단계 generation")));
    expect(result.stdout.toString()).toBe("");
    expect(accepted.count).toBe(0);
    for (const material of [signingPem, leaf.keyPem, "PRIVATE KEY"]) expect(stderr).not.toContain(material);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
