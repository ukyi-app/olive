import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { closeSync, constants, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { REVISION as CONTRACT_REVISION } from "../src/contract/v1/schema.ts";
import { REVISION as SUPERVISOR_REVISION } from "../src/main/supervisor.ts";
import { ACCOUNT_REGISTRY_LIMITS } from "../src/supervisor/accounts/registry.ts";
import { readText, root } from "./files.ts";

const pkg = JSON.parse(await readText("package.json"));

// PORT를 주고도 바로 끝나면 그 진입점은 아무 포트도 쥐고 있지 않다.
function run(entry: string) {
  return Bun.spawnSync([process.execPath, entry], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", PORT: "8080" },
    timeout: 10_000,
  });
}

// 감독 진입점이 OLIVE_POLICY_REVISION을 보는 꼴은 계약 스키마의 손 사본이다. 계약 꼴만 바뀌면 모든 실행기의 정책 대조가 mismatch가 된다.
test("entrypoints: supervisor의 REVISION은 계약 v1 스키마(hello의 revision 칸)의 꼴과 같다", () => {
  expect(SUPERVISOR_REVISION.source).toBe(CONTRACT_REVISION.source);
  expect(SUPERVISOR_REVISION.flags).toBe(CONTRACT_REVISION.flags);
});

// 감독 진입점은 환경이 없으면 아무 파일도 읽기 전에 91로 끝난다. 환경마다의 경우는 test/supervisor/runtime/entry.test.ts가 본다.
// 두 역할 진입점이 모두 조립을 갖춰 자리 진입점(69)을 쓰는 역할은 없다.
test("entrypoints: supervisor는 환경이 없으면 첫 이름을 한 줄 찍고 91로 끝난다", () => {
  const result = run("src/main/supervisor.ts");
  expect(result.exitCode).toBe(91);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe(`olive supervisor ${pkg.version}: 환경 OLIVE_SUPERVISOR_PORT이(가) 없다\n`);
});

// 시험 현관 대역(D-109·D-125). 운영 값(시험 작업 꺼짐, 또는 클러스터 이름이 vm이 아님)에서 켜거나 on·off 밖의 값이면 아무 파일도 읽기 전에 91이다.
// 대역이 없거나 시험 값(둘 다 on이고 이름이 vm)이면 환경을 지나 재료 읽기에서 92로 끝나고(경로가 없다), 그 전에 고른 현관을 기록에 한 줄 남긴다. 환경 값마다의 경우는 test/supervisor/frontdoor/test-double.test.ts가 본다.
test("entrypoints: supervisor는 시험 현관 대역을 운영 값에서 켜거나 값이 틀리면 91로, 대역 없음·시험 값이면 환경을 지나 92로 끝난다", () => {
  const env = {
    OLIVE_SUPERVISOR_PORT: "8443",
    OLIVE_LEDGER_DIR: "/olive-absent/ledger",
    OLIVE_SIGNING_KEY_DIR: "/olive-absent/signing",
    OLIVE_ACCOUNTS_DIR: "/olive-absent/accounts",
    OLIVE_TLS_DIR: "/olive-absent/tls",
    OLIVE_TRUST_DIR: "/olive-absent/trust",
    OLIVE_REGISTRY_FILE: "/olive-absent/registry.json",
    OLIVE_ENVIRONMENT: "home",
    OLIVE_TARGETS: JSON.stringify([{ target: "reader", namespace: "olive-reader", roles: ["isolated_reader"] }]),
    OLIVE_POLICY_REVISION: "policy-1",
    OLIVE_RESULT_DIR: "/olive-absent/results",
  };
  const spawn = (extra: Record<string, string>) =>
    Bun.spawnSync([process.execPath, "src/main/supervisor.ts"], { cwd: root, env: { PATH: process.env.PATH ?? "", ...env, ...extra }, timeout: 10_000 });
  const refused = `olive supervisor ${pkg.version}: 환경 OLIVE_TEST_FRONTDOOR이(가) 틀렸다\n`;
  const refusedEnv: Record<string, string>[] = [
    { OLIVE_TEST_FRONTDOOR: "on" },
    { OLIVE_TEST_JOBS: "off", OLIVE_TEST_FRONTDOOR: "on" },
    { OLIVE_TEST_JOBS: "on", OLIVE_TEST_FRONTDOOR: "yes" },
    // 시험 작업이 켜져도 클러스터 이름(여기서는 home)이 vm이 아니면 거절한다.
    { OLIVE_TEST_JOBS: "on", OLIVE_TEST_FRONTDOOR: "on" },
  ];
  for (const extra of refusedEnv) {
    const result = spawn(extra);
    expect([JSON.stringify(extra), result.exitCode, result.stdout.toString(), result.stderr.toString()]).toEqual([JSON.stringify(extra), 91, "", refused]);
  }
  for (const [extra, mode] of [
    [{}, "absent"],
    [{ OLIVE_TEST_JOBS: "on", OLIVE_TEST_FRONTDOOR: "off" }, "absent"],
    [{ OLIVE_ENVIRONMENT: "vm", OLIVE_TEST_JOBS: "on", OLIVE_TEST_FRONTDOOR: "on" }, "test_double"],
  ] as const) {
    const result = spawn(extra);
    const lines = result.stderr.toString().split("\n");
    expect([mode, result.exitCode, lines[0]]).toEqual([mode, 92, `olive supervisor: front_door mode=${mode}`]);
    expect(lines).toContain(`olive supervisor ${pkg.version}: 기동 단계 material에서 멈췄다(certificate:unreadable)`);
  }
});

// 실제 현관(D-202·D-229·D-222·D-200). 목록(LIVE_FRONT_DOOR_ENVIRONMENTS) 밖 이름에서 켜거나 시험 현관 대역과 함께 켜거나 값이 틀리면 아무 파일도 읽기 전에 91이다.
// 운영 이름에서 시험 고정 답을 함께 켜도 91이다. 목록의 이름이면 고른 현관을 기록 첫 줄에 남기고 키 두 파일을 읽는다: 읽지 못하면 그 환경 이름으로 91(빈 키로 뜨지 않는다), 읽으면 조립의 설정
// 검사(필수 이웃이 현관 하나인가, 네임스페이스 꼴)를 지나 재료 읽기에서 92로 끝난다(경로가 없다). 값마다의 경우는 test/supervisor/runtime/entry-live.test.ts가 본다.
test("entrypoints: supervisor는 실제 현관을 목록 밖 이름·대역과 함께 켜면 91, 키 파일이 없으면 91, vm·prod 이름과 키가 있으면 조립의 설정 검사를 지나 92로 끝난다", () => {
  const env = {
    OLIVE_SUPERVISOR_PORT: "8443",
    OLIVE_LEDGER_DIR: "/olive-absent/ledger",
    OLIVE_SIGNING_KEY_DIR: "/olive-absent/signing",
    OLIVE_ACCOUNTS_DIR: "/olive-absent/accounts",
    OLIVE_TLS_DIR: "/olive-absent/tls",
    OLIVE_TRUST_DIR: "/olive-absent/trust",
    OLIVE_REGISTRY_FILE: "/olive-absent/registry.json",
    OLIVE_ENVIRONMENT: "vm",
    OLIVE_TARGETS: JSON.stringify([{ target: "reader", namespace: "olive-reader", roles: ["isolated_reader"] }]),
    OLIVE_POLICY_REVISION: "policy-1",
    OLIVE_RESULT_DIR: "/olive-absent/results",
  };
  const keys = mkdtempSync(join(tmpdir(), "olive-live-frontdoor-"));
  // 이 폴더에는 시험이 만든 개인 키 PEM이 들어 있다. 실패해도 남기지 않는다.
  try {
    const front = generateKeyPairSync("ed25519");
    const supervisor = generateKeyPairSync("ed25519");
    writeFileSync(join(keys, "front-door.pub"), front.publicKey.export({ type: "spki", format: "pem" }).toString());
    writeFileSync(join(keys, "supervisor-v2.key"), supervisor.privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    const live = {
      OLIVE_LIVE_FRONTDOOR: "on",
      OLIVE_FRONTDOOR_NAMESPACE: "olive-frontdoor",
      OLIVE_FRONTDOOR_KEY_FILE: join(keys, "front-door.pub"),
      OLIVE_V2_SIGNING_KEY_FILE: join(keys, "supervisor-v2.key"),
    };
    const spawn = (extra: Record<string, string>) =>
      Bun.spawnSync([process.execPath, "src/main/supervisor.ts"], { cwd: root, env: { PATH: process.env.PATH ?? "", ...env, ...extra }, timeout: 10_000 });
    const refused = `olive supervisor ${pkg.version}: 환경 OLIVE_LIVE_FRONTDOOR이(가) 틀렸다\n`;
    for (const extra of [
      // 목록(LIVE_FRONT_DOOR_ENVIRONMENTS) 밖 이름이면 실제 현관을 받지 않는다.
      { ...live, OLIVE_ENVIRONMENT: "home" },
      // 시험 현관 대역과 함께(현관은 하나다).
      { ...live, OLIVE_TEST_JOBS: "on", OLIVE_TEST_FRONTDOOR: "on" },
      { ...live, OLIVE_LIVE_FRONTDOOR: "yes" },
    ]) {
      const result = spawn(extra);
      expect([JSON.stringify(extra), result.exitCode, result.stdout.toString(), result.stderr.toString()]).toEqual([JSON.stringify(extra), 91, "", refused]);
    }
    for (const [extra, line] of [
      [{ ...live, OLIVE_FRONTDOOR_KEY_FILE: join(keys, "absent.pub") }, "환경 OLIVE_FRONTDOOR_KEY_FILE의 키를 쓸 수 없다(unreadable)"],
      [{ ...live, OLIVE_V2_SIGNING_KEY_FILE: join(keys, "absent.key") }, "환경 OLIVE_V2_SIGNING_KEY_FILE의 키를 쓸 수 없다(unreadable)"],
      // 공개 키 자리에 개인 키를 두면 공개 키로 꺼내 쓰지 않는다.
      [{ ...live, OLIVE_FRONTDOOR_KEY_FILE: join(keys, "supervisor-v2.key") }, "환경 OLIVE_FRONTDOOR_KEY_FILE의 키를 쓸 수 없다(not_public)"],
    ] as const) {
      const result = spawn(extra);
      const lines = result.stderr.toString().split("\n");
      expect([line, result.exitCode, result.stdout.toString(), lines[0], lines.at(-2)]).toEqual([line, 91, "", "olive supervisor: front_door mode=live", `olive supervisor ${pkg.version}: ${line}`]);
      expect(result.stderr.toString()).not.toContain("PRIVATE KEY");
    }
    // 운영 이름에서 시험 고정 답을 켜면 실제 현관이 있어도 91이다(운영에 시험 길을 열지 않는다).
    const prodReply = spawn({ ...live, OLIVE_ENVIRONMENT: "prod", OLIVE_TEST_REPLY: "on" });
    expect([prodReply.exitCode, prodReply.stdout.toString(), prodReply.stderr.toString()]).toEqual([91, "", `olive supervisor ${pkg.version}: 환경 OLIVE_TEST_REPLY이(가) 틀렸다\n`]);
    // 목록의 이름 + 실제 현관 + 키: 조립의 설정 검사(D-222의 필수 이웃 하나, 네임스페이스)를 지나 재료 읽기(92)에서 멈춘다.
    for (const environment of ["vm", "prod"]) {
      const accepted = spawn({ ...live, OLIVE_ENVIRONMENT: environment });
      const lines = accepted.stderr.toString().split("\n");
      expect([environment, accepted.exitCode, lines[0], lines[2]]).toEqual([environment, 92, "olive supervisor: front_door mode=live", "olive supervisor: test_assign mode=off plans=0 requestBudget=admin:0,alert:0"]);
      expect(lines).toContain(`olive supervisor ${pkg.version}: 기동 단계 material에서 멈췄다(certificate:unreadable)`);
      expect(accepted.stderr.toString()).not.toContain("config");
    }
  } finally {
    rmSync(keys, { recursive: true, force: true });
  }
});

// 계정 등록 설정이 끝나지 않는 파일인 감독. FIFO에 쓰는 쪽을 열어 두면 진입점의 읽기는 자료를 기다린 채 멎는다. 기한과 틀린 설정은
// test/supervisor/admin/accounts-boot.test.ts가 본다.
async function endlessRegistry(act: (child: Bun.Subprocess, writer: number) => void): Promise<{ ended: number | string; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), "olive-accounts-"));
  const path = join(dir, "registry.json");
  let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  let writer: number | undefined;
  try {
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
    child = Bun.spawn([process.execPath, "src/main/supervisor.ts"], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        OLIVE_SUPERVISOR_PORT: "8443",
        OLIVE_LEDGER_DIR: "/olive-absent/ledger",
        OLIVE_SIGNING_KEY_DIR: "/olive-absent/signing",
        OLIVE_ACCOUNTS_DIR: "/olive-absent/accounts",
        OLIVE_TLS_DIR: "/olive-absent/tls",
        OLIVE_TRUST_DIR: "/olive-absent/trust",
        OLIVE_REGISTRY_FILE: "/olive-absent/registry.json",
        OLIVE_ENVIRONMENT: "home",
        OLIVE_TARGETS: JSON.stringify([{ target: "reader", namespace: "olive-reader", roles: ["isolated_reader"] }]),
        OLIVE_POLICY_REVISION: "policy-1",
        OLIVE_RESULT_DIR: "/olive-absent/results",
        OLIVE_ACCOUNT_REGISTRY_FILE: path,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    // 읽는 쪽이 열기 전에는 ENXIO다. 열리면 진입점이 읽기에 들어간 것이다.
    for (let left = 1_000; writer === undefined && left > 0 && child.exitCode === null; left -= 1) {
      try {
        writer = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
      } catch (error) {
        if ((error as { code?: unknown }).code !== "ENXIO") throw error;
        await Bun.sleep(10);
      }
    }
    expect(writer).toBeDefined();
    await Bun.sleep(100);
    expect(child.exitCode).toBeNull();
    act(child, writer!);
    const ended = await Promise.race([child.exited, Bun.sleep(3_000).then(() => "멎음")]);
    return { ended, stderr: ended === "멎음" ? "" : await new Response(child.stderr).text() };
  } finally {
    if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (writer !== undefined) closeSync(writer);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("entrypoints: supervisor는 계정 등록 설정의 읽기가 멎은 채 SIGTERM을 받으면 0으로 끝난다", async () => {
  const { ended, stderr } = await endlessRegistry((child) => child.kill("SIGTERM"));
  expect(ended).toBe(0);
  expect(stderr).toEndWith(`olive supervisor ${pkg.version}: 기동 단계 aborted에서 멈췄다(account_registry)\n`);
});

test("entrypoints: supervisor는 계정 등록 설정이 상한을 넘으면 파일의 끝을 기다리지 않고 91로 끝난다", async () => {
  const { ended, stderr } = await endlessRegistry((_child, writer) => writeSync(writer, new Uint8Array(ACCOUNT_REGISTRY_LIMITS.maxBytes + 1).fill(0x20)));
  expect(ended).toBe(91);
  expect(stderr).toEndWith(`olive supervisor ${pkg.version}: 기동 단계 config에서 멈췄다(accountRegistry:too_large)\n`);
});

// 배정 값 세 환경(D-126의 고정 계정 별칭, D-111의 계정 자격 판, 역할별 기대 프로필 revision). 꼴이 틀리면 아무 파일도 읽기 전에 91이고, 맞거나 없으면 환경을 지나
// 재료 읽기에서 92로 끝난다(경로가 없다). 그 전에 채운 값의 요약을 기록에 한 줄 남긴다. 값마다의 경우는 test/supervisor/runtime/assign-policy.test.ts가 본다.
test("entrypoints: supervisor는 배정 판 값의 꼴이 틀리면 91로, 없거나 맞으면 환경을 지나 92로 끝난다", () => {
  const env = {
    OLIVE_SUPERVISOR_PORT: "8443",
    OLIVE_LEDGER_DIR: "/olive-absent/ledger",
    OLIVE_SIGNING_KEY_DIR: "/olive-absent/signing",
    OLIVE_ACCOUNTS_DIR: "/olive-absent/accounts",
    OLIVE_TLS_DIR: "/olive-absent/tls",
    OLIVE_TRUST_DIR: "/olive-absent/trust",
    OLIVE_REGISTRY_FILE: "/olive-absent/registry.json",
    OLIVE_ENVIRONMENT: "home",
    OLIVE_TARGETS: JSON.stringify([{ target: "reader", namespace: "olive-reader", roles: ["isolated_reader"] }]),
    OLIVE_POLICY_REVISION: "policy-1",
    OLIVE_RESULT_DIR: "/olive-absent/results",
  };
  const spawn = (extra: Record<string, string>) =>
    Bun.spawnSync([process.execPath, "src/main/supervisor.ts"], { cwd: root, env: { PATH: process.env.PATH ?? "", ...env, ...extra }, timeout: 10_000 });
  for (const [extra, name] of [
    [{ OLIVE_ACCOUNT_NAME: "Claude_Work" }, "OLIVE_ACCOUNT_NAME"],
    [{ OLIVE_ACCOUNT_REVISION: "-bad" }, "OLIVE_ACCOUNT_REVISION"],
    [{ OLIVE_PROFILE_REVISIONS: "not json" }, "OLIVE_PROFILE_REVISIONS"],
    [{ OLIVE_PROFILE_REVISIONS: '{"no_role":"p"}' }, "OLIVE_PROFILE_REVISIONS"],
  ] as const) {
    const result = spawn(extra);
    expect([name, result.exitCode, result.stdout.toString(), result.stderr.toString()]).toEqual([name, 91, "", `olive supervisor ${pkg.version}: 환경 ${name}이(가) 틀렸다\n`]);
  }
  for (const [extra, summary] of [
    [{}, "accountRevision=false profileRevisions=none accounts=0"],
    [{ OLIVE_ACCOUNT_REVISION: "acct-1", OLIVE_PROFILE_REVISIONS: '{"isolated_reader":"prof-1"}' }, "accountRevision=true profileRevisions=single accounts=0"],
    [{ OLIVE_ACCOUNT_NAME: "claude-work", OLIVE_ACCOUNT_REVISION: "acct-1" }, "accountRevision=true profileRevisions=none accounts=1"],
  ] as const) {
    const result = spawn(extra);
    const lines = result.stderr.toString().split("\n");
    expect([summary, result.exitCode, lines[1]]).toEqual([summary, 92, `olive supervisor: assign_inputs ${summary}`]);
  }
});

// 시험 배정 값(O-D). 운영 값(OLIVE_TEST_JOBS 없음·빈 값·off)은 실행 계획 0·요청 한도 0·사실 모름(mode=off) 그대로이고, 시험 값(on)에서만 시험 숫자다.
// 환경을 지나 재료 읽기에서 92로 끝나기 전에 기록 test_assign 한 줄을 남긴다. 값과 조립의 사실 공급자는 test/supervisor/runtime/test-assign.test.ts가 본다.
test("entrypoints: supervisor는 운영 값에서 시험 배정 값을 쓰지 않고(mode=off·계획 0·한도 0), 시험 값에서만 시험 숫자를 쓴다", () => {
  const env = {
    OLIVE_SUPERVISOR_PORT: "8443",
    OLIVE_LEDGER_DIR: "/olive-absent/ledger",
    OLIVE_SIGNING_KEY_DIR: "/olive-absent/signing",
    OLIVE_ACCOUNTS_DIR: "/olive-absent/accounts",
    OLIVE_TLS_DIR: "/olive-absent/tls",
    OLIVE_TRUST_DIR: "/olive-absent/trust",
    OLIVE_REGISTRY_FILE: "/olive-absent/registry.json",
    OLIVE_ENVIRONMENT: "home",
    OLIVE_TARGETS: JSON.stringify([{ target: "diagnosis", namespace: "olive-diagnosis", roles: ["diagnosis"] }]),
    OLIVE_POLICY_REVISION: "policy-1",
    OLIVE_RESULT_DIR: "/olive-absent/results",
  };
  const spawn = (extra: Record<string, string>) =>
    Bun.spawnSync([process.execPath, "src/main/supervisor.ts"], { cwd: root, env: { PATH: process.env.PATH ?? "", ...env, ...extra }, timeout: 10_000 });
  const off = "olive supervisor: test_assign mode=off plans=0 requestBudget=admin:0,alert:0";
  const on = "olive supervisor: test_assign mode=on plans=1 requestBudget=admin:1000,alert:1000";
  for (const [extra, line] of [
    [{}, off],
    [{ OLIVE_TEST_JOBS: "" }, off],
    [{ OLIVE_TEST_JOBS: "off" }, off],
    [{ OLIVE_TEST_JOBS: "on" }, on],
    [{ OLIVE_ENVIRONMENT: "vm", OLIVE_TEST_JOBS: "on", OLIVE_TEST_FRONTDOOR: "on" }, on],
  ] as const) {
    const result = spawn(extra);
    const lines = result.stderr.toString().split("\n");
    expect([JSON.stringify(extra), result.exitCode, lines[2]]).toEqual([JSON.stringify(extra), 92, line]);
  }
});

// 장부 초기화 진입점(D-110)은 환경이 없으면 장부를 열기 전에 91로 끝난다. 만들기·거절·바이트 무변화는 test/ledger-init.test.ts가 본다.
test("entrypoints: ledger-init은 환경이 없으면 이름을 한 줄 찍고 91로 끝난다", () => {
  const result = run("src/main/ledger-init.ts");
  expect(result.exitCode).toBe(91);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe(`olive ledger-init ${pkg.version}: 환경 OLIVE_LEDGER_DIR이(가) 없다\n`);
});

// 실행기 진입점은 환경이 없으면 감독에 붙기 전에 81로 끝난다. 환경마다의 경우와 연결 0은 test/executor/entry.test.ts가 본다.
test("entrypoints: executor는 환경이 없으면 첫 이름을 한 줄 찍고 81로 끝난다", () => {
  const result = run("src/main/executor.ts");
  expect(result.exitCode).toBe(81);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe(`olive executor ${pkg.version}: 환경 OLIVE_ROLE이(가) 없다\n`);
});

// 세션 실행기 진입점은 환경이 없으면 감독에 붙기 전에 작업자 실행기와 같은 81로 끝난다. 환경마다의 경우는 test/session/config.test.ts가 본다.
test("entrypoints: session-executor는 환경이 없으면 첫 이름을 한 줄 찍고 81로 끝난다", () => {
  const result = run("src/main/session-executor.ts");
  expect(result.exitCode).toBe(81);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe(`olive session-executor ${pkg.version}: 환경 OLIVE_INSTANCE이(가) 없다\n`);
});

// 대리 진입점(역할 컨테이너의 PID 1)은 링크 소켓 경로가 없으면 무엇도 하기 전에 81로 끝난다.
test("entrypoints: role-agent는 OLIVE_AGENT_SOCKET이 없으면 한 줄 찍고 81로 끝난다", () => {
  const result = run("src/main/role-agent.ts");
  expect(result.exitCode).toBe(81);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe("olive role-agent: 환경 OLIVE_AGENT_SOCKET이(가) 없다\n");
});

// 대리 설치 진입점(init 컨테이너)은 환경을 읽지 않고 고정 경로만 쓴다. 이미지 밖(이 시험이 도는 곳)에는 원본이 없어 아무것도 쓰기 전에 90으로 끝난다.
// 복사·모드·대조·덮어쓰기와 다른 코드는 test/agent-install.test.ts가 임시 폴더로 본다.
test("entrypoints: agent-install은 이미지 밖에서 원본이 없으면 한 줄 찍고 90으로 끝난다", async () => {
  expect(await Bun.file("/opt/olive/olive-agent").exists()).toBe(false);
  const result = run("src/main/agent-install.ts");
  expect(result.exitCode).toBe(90);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe("olive agent-install: source 단계에서 멈췄다(/opt/olive/olive-agent → /opt/olive-agent/olive-agent)\n");
});

// 결과 폴더 준비 진입점(감독 파드의 init 컨테이너)은 환경이 없으면 파일을 부르기 전에 91로 끝난다. 만들기·고치기·거절은 test/result-dir-init.test.ts가 임시 폴더로 본다.
test("entrypoints: result-dir-init은 환경이 없으면 한 줄 찍고 91로 끝난다", () => {
  const result = run("src/main/result-dir-init.ts");
  expect(result.exitCode).toBe(91);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe(`olive result-dir-init ${pkg.version}: 환경 OLIVE_RESULT_DIR이(가) 없다\n`);
});

test("entrypoints: 이미지 기본 명령(no-role)은 역할을 고르라고 한 줄 찍고 64로 끝난다", () => {
  const result = run("src/main/no-role.ts");
  expect(result.exitCode).toBe(64);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toMatch(/^olive \S+: 역할을 고르지 않았다\. [^\n]*\n$/);
});

// 실행기는 감독에 먼저 붙는 쪽이다. 듣는 곳은 역할 컨테이너의 대리가 붙는 경로 유닉스 소켓 한 파일(agent-listener.ts)뿐이다(D-102).
// TCP·abstract 소켓은 듣지 않는다. 실행기 진입점에서 닿는 로컬 모듈 전체를 본다.
const LISTENER = "src/executor/agent-listener.ts";
const listening = /\bBun\.(serve|listen|udpSocket)\b|\bcreateServer\b|\.listen\(/;
// 그 한 파일의 듣기: Bun.listen 하나이고 unix 경로만 넘긴다(hostname·port 없음).
const ALLOWED_LISTEN = /\bBun\.listen\s*(?:<[^>]*>)?\s*\(\s*\{\s*unix\s*:\s*path\s*,\s*socket\s*:/;
const unixOnly = (source: string) =>
  [...source.matchAll(/\bBun\.listen\b/g)].length === 1 &&
  ALLOWED_LISTEN.test(source) &&
  // 허용한 그 호출을 뺀 나머지에서 다른 듣기를 찾는다(허용한 호출의 ".listen("을 이 규칙이 잡지 않게).
  !/\bBun\.(serve|udpSocket)\b|\bcreateServer\b|\.listen\(/.test(source.replace(ALLOWED_LISTEN, "")) &&
  !/\b(hostname|port)\s*:/.test(source);

test("entrypoints: 경로 유닉스 소켓만 듣는다는 확인이 TCP·두 번 듣기를 잡는다", async () => {
  expect(unixOnly(await Bun.file(join(root, LISTENER)).text())).toBe(true);
  // 정상 대조군(타입 인자 없음)과, 거기서 한 가지씩만 바꾼 음성 대조군.
  const normal = "Bun.listen({ unix: path, socket: {} });";
  expect(unixOnly(normal)).toBe(true);
  expect(unixOnly(`${normal} ${normal}`)).toBe(false);
  // 호출 수 규칙만 어기는 꼴: 타입 인자가 있으면 두 번째 호출이 ".listen("에 걸리지 않는다.
  const typed = "Bun.listen<Data>({ unix: path, socket: {} });";
  expect(unixOnly(typed)).toBe(true);
  expect(unixOnly(`${typed} ${typed}`)).toBe(false);
  // 호출 모양 규칙만 어기는 꼴: 주소 금지어 없이 옵션을 다른 값으로 넘긴다(그 안에 무엇이 있는지 이 확인은 모른다).
  expect(unixOnly("Bun.listen<Data>(options);")).toBe(false);
  expect(unixOnly('Bun.listen({ hostname: "0.0.0.0", socket: {} });')).toBe(false);
  expect(unixOnly(`${normal} const tcp = { port: 9 };`)).toBe(false);
  expect(unixOnly(`${normal} server.listen(9);`)).toBe(false);
});

// 진입점에서 import로 닿는 로컬 모듈 전체.
async function reachable(entry: string): Promise<Map<string, string>> {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const seen = new Map<string, string>();
  const queue = [join(root, entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    const source = await Bun.file(file).text();
    seen.set(file, source);
    for (const { path } of transpiler.scanImports(source)) {
      if (!path.startsWith(".")) continue;
      const resolved = Bun.resolveSync(path, dirname(file));
      if (resolved.endsWith(".ts")) queue.push(resolved);
    }
  }
  return seen;
}

// 대리는 제어가 듣는 소켓에 붙는 쪽이다. 대리가 들으면 같은 uid의 역할 프로그램이 그 자리를 바꿔치기할 수 있다(agent.md).
test("entrypoints: 대리 진입점에서 닿는 코드에 듣는 API가 없다", async () => {
  const files = await reachable("src/main/role-agent.ts");
  for (const [file, source] of files) expect(listening.test(source), relative(root, file)).toBe(false);
  expect(files.size).toBeGreaterThan(1);
});

// 장부 초기화는 관리자가 한 번 돌리고 끝나는 명령이다. 듣는 곳이 없다.
test("entrypoints: 장부 초기화 진입점에서 닿는 코드에 듣는 API가 없다", async () => {
  const files = await reachable("src/main/ledger-init.ts");
  for (const [file, source] of files) expect(listening.test(source), relative(root, file)).toBe(false);
  expect(files.size).toBeGreaterThan(1);
});

// 장부 사본 작업(D-266)은 감독에 먼저 붙는 쪽이다. 듣는 곳이 없다.
test("entrypoints: 장부 사본 작업 진입점에서 닿는 코드에 듣는 API가 없다", async () => {
  const files = await reachable("src/main/ledger-copy.ts");
  for (const [file, source] of files) expect(listening.test(source), relative(root, file)).toBe(false);
  expect(files.size).toBeGreaterThan(1);
});

// 장부 사본 작업은 환경이 없으면 감독에 붙기 전에 settings(110)로 끝난다. 환경이 있을 때의 경우는 test/ledger-copy/copy.test.ts가 본다.
test("entrypoints: ledger-copy는 환경이 없으면 첫 이름을 한 줄 찍고 110으로 끝난다", () => {
  const result = run("src/main/ledger-copy.ts");
  expect(result.exitCode).toBe(110);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe(`olive ledger-copy ${pkg.version}: 환경 OLIVE_SUPERVISOR_ADDR이(가) 없다\n`);
});

// 결과 폴더 준비는 init 컨테이너에서 한 번 돌고 끝나는 명령이다. 듣는 곳이 없다.
test("entrypoints: 결과 폴더 준비 진입점에서 닿는 코드에 듣는 API가 없다", async () => {
  const files = await reachable("src/main/result-dir-init.ts");
  for (const [file, source] of files) expect(listening.test(source), relative(root, file)).toBe(false);
  expect(files.size).toBe(1);
});

// 관측 중계는 클러스터를 읽는 토큰을 쥔 채 듣는 유일한 프로세스다. 듣는 곳은 relay.ts의 HTTP 서버 하나이고, API 서버로 나가는 곳은 upstream.ts 하나다.
test("entrypoints: 관측 중계에서 닿는 코드가 듣는 곳은 relay.ts, 나가는 곳은 upstream.ts 하나씩이고 파일 쓰기와 프로세스 띄우기가 없다", async () => {
  const files = await reachable("src/main/observation-relay.ts");
  const having = (pattern: RegExp) => [...files].filter(([, source]) => pattern.test(source)).map(([file]) => relative(root, file));
  expect(having(anyListening)).toEqual(["src/observation/relay.ts"]);
  const relay = files.get(join(root, "src/observation/relay.ts"))!;
  expect([...relay.matchAll(/\bcreateServer\(/g), ...relay.matchAll(/\.listen\(/g)]).toHaveLength(2);
  expect(having(/\bfetch\(|\bBun\.connect\b|\bnode:(?:https|http2|tls|dgram)\b/)).toEqual(["src/observation/upstream.ts"]);
  expect([...files.get(join(root, "src/observation/upstream.ts"))!.matchAll(/\bfetch\(/g)]).toHaveLength(1);
  expect(having(/\bnode:(?:fs|child_process|worker_threads)\b|\bBun\.(?:spawn|spawnSync|\$)/)).toEqual([]);
  // 중계는 감독·실행기·계약과 따로 선다. 닿기 시작하면 중계 파드가 그 역할의 코드까지 싣게 된다. 예외는 진단의 표 둘이다: 정한 오류 구절(진단이 짓는 질의와 중계가 받는 질의)과 전체 목록의 요약(진단이 읽는 칸과 중계가 남기는 칸)은 원천이 같아야 한다.
  expect([...files.keys()].map((file) => relative(root, file)).filter((file) => !/^src\/(?:observation|secret-scan)\//.test(file)).sort()).toEqual(["src/diagnosis/list-brief.ts", "src/diagnosis/log-phrases.ts", "src/main/observation-relay.ts"]);
});

test("entrypoints: 다른 진입점은 관측 중계의 코드에 닿지 않는다", async () => {
  for (const entry of await Array.fromAsync(new Bun.Glob("src/main/*.ts").scan({ cwd: root }))) {
    if (entry === "src/main/observation-relay.ts") continue;
    const files = [...(await reachable(entry)).keys()].map((file) => relative(root, file));
    expect([entry, files.filter((file) => file.startsWith("src/observation/"))]).toEqual([entry, []]);
  }
});

// 진단 역할 프로그램과 연결기는 자격과 모델 곁에서 돈다. 나가는 곳은 관측 중계에 묻는 한 자리이고, 띄우는 곳은 Claude Code를 띄우는 한 자리다.
test("entrypoints: 진단에서 닿는 코드는 듣지 않고, 나가는 곳은 relay-client.ts, 프로세스를 띄우는 곳은 claude.ts 하나씩이다", async () => {
  const files = new Map([...(await reachable("src/main/diagnosis.ts")), ...(await reachable("src/main/diagnosis-mcp.ts"))]);
  const having = (pattern: RegExp) => [...files].filter(([, source]) => pattern.test(source)).map(([file]) => relative(root, file));
  expect(having(anyListening)).toEqual([]);
  expect(having(/(?<![.\w])fetch\(|\bBun\.connect\b|\bnode:(?:http|https|http2|tls|net|dgram)\b/).sort()).toEqual(["src/diagnosis/relay-client.ts", "src/diagnosis/settings.ts"]);
  // settings.ts는 주소의 꼴만 본다.
  expect(files.get(join(root, "src/diagnosis/settings.ts"))).toContain('import { isIP } from "node:net";');
  expect(having(/\bnode:child_process\b|\bBun\.(?:spawn|spawnSync|\$)/)).toEqual(["src/diagnosis/claude.ts"]);
  expect([...files.get(join(root, "src/diagnosis/claude.ts"))!.matchAll(/\bBun\.spawn\b/g)]).toHaveLength(1);
});

test("entrypoints: 작성 역할 프로그램에서 닿는 코드는 듣지 않고, 나가는 곳은 src/github/get.ts, 띄우는 곳은 src/author의 claude.ts와 sandbox.ts뿐이다", async () => {
  const files = await reachable("src/main/author.ts");
  const having = (pattern: RegExp) => [...files].filter(([, source]) => pattern.test(source)).map(([path]) => relative(root, path)).sort();
  expect(having(anyListening)).toEqual([]);
  // settings.ts는 주소의 꼴만 본다.
  expect(having(/(?<![.\w])fetch\(|\bBun\.connect\b|\bnode:(?:http|https|http2|tls|net|dgram)\b/)).toEqual(["src/diagnosis/settings.ts", "src/github/get.ts"]);
  // 진단의 claude.ts에서는 질문을 감싸는 함수만 가져온다.
  expect(having(/\bnode:child_process\b|\bBun\.(?:spawn|spawnSync|\$)/)).toEqual(["src/author/claude.ts", "src/author/sandbox.ts", "src/diagnosis/claude.ts"]);
  expect(having(/\bstartModel\b/)).toEqual(["src/diagnosis/claude.ts"]);
});

test("entrypoints: 자체 리뷰 역할 프로그램에서 닿는 코드는 듣지 않고, 스스로 나가는 곳은 src/github/get.ts, 띄우는 곳은 src/claude/ask.ts뿐이다", async () => {
  const files = await reachable("src/main/reviewer.ts");
  const having = (pattern: RegExp) => [...files].filter(([, source]) => pattern.test(source)).map(([path]) => relative(root, path)).sort();
  expect(having(anyListening)).toEqual([]);
  // settings.ts는 주소의 꼴만 본다.
  expect(having(/(?<![.\w])fetch\(|\bBun\.connect\b|\bnode:(?:http|https|http2|tls|net|dgram)\b/)).toEqual(["src/diagnosis/settings.ts", "src/github/get.ts"]);
  // 검증 모듈에서 남은 프로세스를 세는 함수를 가져오느라 sandbox.ts에도 닿는다. 부르는 곳은 검증뿐이고, 이 역할은 검증을 부르지 않는다.
  expect(having(/\bnode:child_process\b|\bBun\.(?:spawn|spawnSync|\$)/)).toEqual(["src/author/sandbox.ts", "src/claude/ask.ts"]);
  expect(having(/\brunSandboxed\b/)).toEqual(["src/author/sandbox.ts", "src/author/verify.ts"]);
  expect(having(/\bverifyBundle\b/)).toEqual(["src/author/verify.ts"]);
});

test("entrypoints: 격리 읽기 역할 프로그램에서 닿는 코드는 듣지 않고, 스스로 나가는 곳은 src/github/get.ts, 띄우는 곳은 src/claude/ask.ts 하나씩이다. 진단의 실행에 닿지 않는다", async () => {
  const files = await reachable("src/main/reader.ts");
  const having = (pattern: RegExp) => [...files].filter(([, source]) => pattern.test(source)).map(([path]) => relative(root, path)).sort();
  expect(having(anyListening)).toEqual([]);
  // settings.ts는 주소의 꼴만 본다.
  expect(having(/(?<![.\w])fetch\(|\bBun\.connect\b|\bnode:(?:http|https|http2|tls|net|dgram)\b/)).toEqual(["src/diagnosis/settings.ts", "src/github/get.ts"]);
  expect(having(/\bnode:child_process\b|\bBun\.(?:spawn|spawnSync|\$)/)).toEqual(["src/claude/ask.ts"]);
  expect([...files.get(join(root, "src/claude/ask.ts"))!.matchAll(/\bBun\.spawn\(/g)]).toHaveLength(1);
});

// 본체 지시문은 판마다 바뀐다. 역할 프로그램이 그 파일에 닿으면 지시문만 바뀌어도 역할 이미지의 큰 층이 새로 생긴다.
test("entrypoints: 역할 프로그램은 본체 지시문 파일에 닿지 않는다", async () => {
  const reaches = async (entry: string) => (await reachable(entry)).has(join(root, "src/body/config.ts"));
  expect(await reaches("src/main/body-init.ts")).toBe(true);
  for (const role of ["author", "diagnosis", "diagnosis-mcp", "reader", "reviewer"]) {
    expect([role, await reaches(`src/main/${role}.ts`)]).toEqual([role, false]);
  }
});

test("entrypoints: observation-relay는 환경이 없으면 첫 이름을 한 줄 찍고 120으로 끝난다", () => {
  const result = run("src/main/observation-relay.ts");
  expect(result.exitCode).toBe(120);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe(`olive observation-relay ${pkg.version}: 환경 OLIVE_OBSERVATION_PORT이(가) 없다\n`);
});

// 환경을 읽는 곳은 열세 진입점뿐이다(장부 초기화와 결과 폴더 준비는 감독과 같은 이름 하나씩만, 본체 init은 출구 프록시 이름 하나만 읽는다). 조립(src/executor/runtime.ts, src/supervisor/runtime/boot.ts)과 핵심(src/executor/, src/agent/,
// src/supervisor/)은 값으로만 받는다.
test("entrypoints: src/에서 환경을 읽는 파일은 src/main/author.ts·src/main/body-init.ts·src/main/diagnosis.ts·src/main/executor.ts·src/main/ledger-copy.ts·src/main/ledger-init.ts·src/main/observation-relay.ts·src/main/reader.ts·src/main/result-dir-init.ts·src/main/reviewer.ts·src/main/role-agent.ts·src/main/session-executor.ts·src/main/supervisor.ts 열셋뿐이다", async () => {
  const readsEnv = /\bprocess\.env\b|\bBun\.env\b|import\.meta\.env/;
  // 대조군: 세 꼴을 모두 잡고, 주석 줄은 빼고 본다(아래 필터).
  expect(["process.env.PORT", "Bun.env.PORT", "import.meta.env.PORT"].every((sample) => readsEnv.test(sample))).toBe(true);
  const found: string[] = [];
  for (const file of (await Array.fromAsync(new Bun.Glob("src/**/*.ts").scan({ cwd: root }))).sort()) {
    const code = (await Bun.file(join(root, file)).text())
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    if (readsEnv.test(code)) found.push(file);
  }
  expect(found).toEqual([
    "src/main/author.ts",
    "src/main/body-init.ts",
    "src/main/diagnosis.ts",
    "src/main/executor.ts",
    "src/main/ledger-copy.ts",
    "src/main/ledger-init.ts",
    "src/main/observation-relay.ts",
    "src/main/reader.ts",
    "src/main/result-dir-init.ts",
    "src/main/reviewer.ts",
    "src/main/role-agent.ts",
    "src/main/session-executor.ts",
    "src/main/supervisor.ts",
  ]);
});

// 감독이 듣는 TCP는 실행기를 받는 연결 서버 하나(tls-server.ts)뿐이다. 감독 진입점에서 닿는 로컬 모듈 전체를 본다.
const SUPERVISOR_LISTENER = "src/supervisor/transport/tls-server.ts";
// 예외 하나: 관리 통로(D-60·D-101)의 경로 유닉스 소켓. kubectl exec로 같은 컨테이너에 들어온 관리 진입점만 붙는 자리라 TCP를 열지 않고,
// 실행기 쪽 듣기와 같은 규칙(unixOnly: unix 경로 하나, hostname·port 없음)을 지킨다.
const SUPERVISOR_ADMIN_LISTENER = "src/supervisor/admin/listener.ts";
// 그 한 파일에서 허용한 세 자리(TLS 서버 만들기, 그 서버의 listen, 감싼 자기 메서드의 호출)를 각각 정확히 한 번 찾아 지운 뒤, 남은 글에서
// 다른 종류의 듣기 API를 찾는다. 횟수만 세면 같은 파일에 붙인 Bun.serve·net.createServer·dgram 같은 두 번째 종류를 놓친다.
const SUPERVISOR_ALLOWED = [/\btls\.createServer\(/, /\bthis\.server\.listen\(this\.options\.port, this\.options\.host,/, /\bawait server\.listen\(\);/];
const anyListening = /\bBun\.(serve|listen|udpSocket)\b|\bcreateServer\b|\bcreateSocket\b|\.listen\(|\.bind\(\s*\d/;
const supervisorTcpOnly = (source: string): boolean => {
  let rest = source;
  for (const allowed of SUPERVISOR_ALLOWED) {
    if ([...source.matchAll(new RegExp(allowed.source, "g"))].length !== 1) return false;
    rest = rest.replace(allowed, "");
  }
  return !anyListening.test(rest);
};

test("entrypoints: 감독 듣기 확인이 허용 파일 안의 두 번째 종류 듣기를 잡는다", async () => {
  const source = await Bun.file(join(root, SUPERVISOR_LISTENER)).text();
  expect(supervisorTcpOnly(source)).toBe(true);
  // 음성 대조군: 허용 파일에 다른 종류의 듣기 하나를 붙이거나 허용한 자리를 하나 더 두면 실패한다.
  for (const extra of ["Bun.serve({ fetch: () => new Response() });", "Bun.listen({ hostname: h, port: 1, socket: {} });", "net.createServer().listen(1);", "dgram.createSocket('udp4');", "tls.createServer({});", "await server.listen();"]) {
    expect(supervisorTcpOnly(`${source}\n${extra}\n`), extra).toBe(false);
  }
});

// 관리 통로 파일에도 감독 듣기 확인을 건다: 실행기 쪽 규칙(unixOnly)에 더해, 허용한 Bun.listen 호출 하나를 지운 나머지에서
// 감독용 듣기 API(UDP createSocket·숫자 포트 bind 포함)를 찾는다. unixOnly만으로는 같은 파일에 붙인 UDP 듣기를 놓친다.
const supervisorUnixOnly = (source: string): boolean => unixOnly(source) && !anyListening.test(source.replace(ALLOWED_LISTEN, ""));

test("entrypoints: 감독 관리 소켓 확인이 허용 파일 안의 두 번째 종류 듣기(UDP 포함)를 잡는다", async () => {
  const source = await Bun.file(join(root, SUPERVISOR_ADMIN_LISTENER)).text();
  expect(supervisorUnixOnly(source)).toBe(true);
  for (const extra of ["Bun.serve({ fetch: () => new Response() });", "Bun.listen({ hostname: h, port: 1, socket: {} });", "net.createServer().listen(1);", "dgram.createSocket('udp4');", "socket.bind(9);", "tls.createServer({});", "await server.listen();"]) {
    expect(supervisorUnixOnly(`${source}\n${extra}\n`), extra).toBe(false);
  }
  // unixOnly 혼자로는 UDP를 잡지 못한다: 위 확인을 따로 두는 까닭.
  expect(unixOnly(`${source}\ndgram.createSocket('udp4');\n`)).toBe(true);
});

test("entrypoints: 감독에서 닿는 코드에 듣는 API는 tls-server.ts와 관리 통로의 경로 유닉스 소켓(admin/listener.ts) 둘뿐이다", async () => {
  const files = await reachable("src/main/supervisor.ts");
  const listeners = [...files].filter(([, source]) => listening.test(source)).map(([file]) => relative(root, file));
  expect(listeners.sort()).toEqual([SUPERVISOR_ADMIN_LISTENER, SUPERVISOR_LISTENER]);
  expect(supervisorUnixOnly(files.get(join(root, SUPERVISOR_ADMIN_LISTENER))!), SUPERVISOR_ADMIN_LISTENER).toBe(true);
  // 그 한 파일의 듣기: tls.createServer 하나와 그 서버의 listen 하나(나머지 ".listen("은 그 파일이 감싼 자기 메서드의 호출이다).
  const source = files.get(join(root, SUPERVISOR_LISTENER))!;
  expect([...source.matchAll(/\bcreateServer\(/g)].length).toBe(1);
  expect([...source.matchAll(/\btls\.createServer\(/g)].length).toBe(1);
  expect([...source.matchAll(/\bthis\.server\.listen\(/g)].length).toBe(1);
  expect(supervisorTcpOnly(source)).toBe(true);
  // 실제 현관의 수신·링크도 감독에서 닿지만(조립이 잇는다) 듣지 않는다: 현관 연결은 같은 TLS 포트(tls-server.ts)에서 신원으로 갈라 받는다.
  for (const reached of ["src/supervisor/transport/frontdoor-socket.ts", "src/supervisor/frontdoor/link.ts", "src/supervisor/frontdoor/effects.ts", "src/supervisor/frontdoor/candidates.ts", "src/supervisor/frontdoor/keys.ts"]) {
    expect(files.has(join(root, reached)), reached).toBe(true);
    expect(listening.test(files.get(join(root, reached))!), reached).toBe(false);
  }
  expect(files.size).toBeGreaterThan(1);
});

test("entrypoints: 실행기에서 닿는 코드에 듣는 API는 agent-listener.ts의 경로 유닉스 소켓 하나뿐이다", async () => {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const seen = new Set<string>();
  const queue = [join(root, "src/main/executor.ts")];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = await Bun.file(file).text();
    if (relative(root, file) === LISTENER) expect(unixOnly(source), LISTENER).toBe(true);
    else expect(listening.test(source), relative(root, file)).toBe(false);
    for (const { path } of transpiler.scanImports(source)) {
      if (path.startsWith(".") && path.endsWith(".ts")) queue.push(join(dirname(file), path));
    }
  }
  expect(seen.size).toBeGreaterThan(1);
});
