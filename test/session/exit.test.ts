// 세션 실행기의 종료 코드 표(SESSION_EXIT)가 한 원천이다. README "세션 실행기 진입점"의 종료 코드 표가 그 값과 같고,
// 작업자와 같은 뜻의 코드는 EXECUTOR_EXIT의 값이며, 세션 전용 코드는 70~74(D-258) 안에서 다른 진입점의 코드와 겹치지 않는다
// (J6: kubelet 재시작 지연과 사람이 코드로 원인을 가른다).
import { expect, test } from "bun:test";
import { join } from "node:path";
import { AGENT_EXIT } from "../../src/agent/agent.ts";
import { BODY_EXIT } from "../../src/body/exit.ts";
import { EXECUTOR_EXIT } from "../../src/executor/runtime.ts";
import { AGENT_INSTALL_EXIT } from "../../src/main/agent-install.ts";
import { LEDGER_INIT_EXIT } from "../../src/main/ledger-init.ts";
import { RESULT_DIR_INIT_EXIT } from "../../src/main/result-dir-init.ts";
import { ROLE_AGENT_EXIT } from "../../src/main/role-agent.ts";
import { SESSION_EXIT } from "../../src/session/runtime.ts";
import { SUPERVISOR_EXIT } from "../../src/supervisor/runtime/boot.ts";

const README = join(import.meta.dir, "../../README.md");

// README의 "## 세션 실행기 진입점" 아래 "### 기동 순서와 종료 코드" 절에서 "| <코드> | `<이름>` | ..." 줄을 읽는다.
async function readmeTable(): Promise<Record<string, number>> {
  const text = await Bun.file(README).text();
  const entry = text.indexOf("## 세션 실행기 진입점");
  expect(entry).toBeGreaterThan(0);
  const start = text.indexOf("### 기동 순서와 종료 코드", entry);
  expect(start).toBeGreaterThan(entry);
  const next = text.indexOf("\n### ", start + 1);
  const section = text.slice(start, next < 0 ? undefined : next);
  const rows: Record<string, number> = {};
  for (const match of section.matchAll(/^\| (\d+) \| `([a-z_]+)` \|/gm)) rows[match[2]!] = Number(match[1]);
  return rows;
}

const SHARED = ["config", "material", "store", "startup_audit", "supervisor_setup", "fatal", "restart_all"] as const;

test("세션 실행기 종료 코드: README 표가 SESSION_EXIT와 같다", async () => {
  expect(await readmeTable()).toEqual({ ...SESSION_EXIT });
});

test("세션 실행기 종료 코드: 같은 뜻은 EXECUTOR_EXIT의 값이고, 세션 전용은 70~74 안에서 서로 다르며 다른 진입점의 코드와 겹치지 않는다", () => {
  for (const name of SHARED) expect(SESSION_EXIT[name]).toBe(EXECUTOR_EXIT[name]);
  const own = Object.entries(SESSION_EXIT)
    .filter(([name]) => !(SHARED as readonly string[]).includes(name))
    .map(([, code]) => code as number);
  expect(own.length).toBeGreaterThan(0);
  for (const code of own) expect(code >= 70 && code <= 74, String(code)).toBe(true);
  expect(new Set(own).size).toBe(own.length);
  // 64·69는 src/main/no-role.ts·placeholder.ts가 import 때 끝나서 값으로 적는다(README "이미지 계약").
  const others = new Set<number>([64, 69]);
  for (const table of [AGENT_EXIT, ROLE_AGENT_EXIT, AGENT_INSTALL_EXIT, EXECUTOR_EXIT, SUPERVISOR_EXIT, LEDGER_INIT_EXIT, RESULT_DIR_INIT_EXIT, BODY_EXIT]) {
    for (const code of Object.values(table)) others.add(code);
  }
  for (const code of own) expect(others.has(code), String(code)).toBe(false);
});
