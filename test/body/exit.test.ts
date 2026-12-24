// 본체 init의 종료 코드 표(BODY_EXIT)가 한 원천이다. README "본체 init(본체 쪽)"의 표가 그 값과 같고(작업 계약 3: 코드 표를 README에 적는다),
// 81(설정, 같은 뜻) 밖의 코드는 다른 진입점의 표와 겹치지 않는다(J6: kubelet 재시작 지연과 사람이 코드로 원인을 가른다).
import { expect, test } from "bun:test";
import { join } from "node:path";
import { AGENT_EXIT } from "../../src/agent/agent.ts";
import { BODY_EXIT } from "../../src/body/exit.ts";
import { EXECUTOR_EXIT } from "../../src/executor/runtime.ts";
import { LEDGER_COPY_EXIT } from "../../src/ledger-copy/job.ts";
import { AGENT_INSTALL_EXIT } from "../../src/main/agent-install.ts";
import { LEDGER_INIT_EXIT } from "../../src/main/ledger-init.ts";
import { RESULT_DIR_INIT_EXIT } from "../../src/main/result-dir-init.ts";
import { ROLE_AGENT_EXIT } from "../../src/main/role-agent.ts";
import { SESSION_EXIT } from "../../src/session/runtime.ts";
import { SUPERVISOR_EXIT } from "../../src/supervisor/runtime/boot.ts";

const README = join(import.meta.dir, "../../README.md");

// README의 "### 본체 init(본체 쪽)" 절에서 "| <코드> | `<이름>` | ..." 줄을 읽는다.
async function readmeTable(): Promise<Record<string, number>> {
  const text = await Bun.file(README).text();
  const start = text.indexOf("### 본체 init(본체 쪽)");
  expect(start).toBeGreaterThan(0);
  const next = text.indexOf("\n## ", start);
  const section = text.slice(start, next < 0 ? undefined : next);
  const rows: Record<string, number> = {};
  for (const match of section.matchAll(/^\| (\d+) \| `([a-z_]+)` \|/gm)) rows[match[2]!] = Number(match[1]);
  return rows;
}

test("본체 init 종료 코드: README 표가 BODY_EXIT와 같다", async () => {
  expect(await readmeTable()).toEqual({ ...BODY_EXIT });
});

test("본체 init 종료 코드: 0·81 밖의 코드는 서로 다르고 다른 진입점의 코드와 겹치지 않는다", () => {
  const own = Object.values(BODY_EXIT).filter((code) => code !== BODY_EXIT.stopped && code !== BODY_EXIT.config);
  expect(new Set(own).size).toBe(own.length);
  expect(BODY_EXIT.config).toBe(EXECUTOR_EXIT.config);
  // 64·69는 src/main/no-role.ts·placeholder.ts가 import 때 끝나서 값으로 적는다(README "이미지 계약").
  const others = new Set<number>([64, 69]);
  for (const table of [AGENT_EXIT, ROLE_AGENT_EXIT, AGENT_INSTALL_EXIT, EXECUTOR_EXIT, SESSION_EXIT, SUPERVISOR_EXIT, LEDGER_COPY_EXIT, LEDGER_INIT_EXIT, RESULT_DIR_INIT_EXIT]) {
    for (const code of Object.values(table)) others.add(code);
  }
  for (const code of own) expect(others.has(code), String(code)).toBe(false);
});
