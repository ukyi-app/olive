// 대리의 필터(src/agent/seal.ts) 가운데 실제로 걸지 않고 보는 것. 막은 호출이 거절되는 것은 test/executor/containment.test.ts의 "실제 프로세스 대리 seal"이,
// 커널이 거절할 때의 답은 같은 파일의 "실제 프로세스 필터 거절"이 본다.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { everyThreadSealed } from "../../src/agent/seal.ts";

test("필터 확인: 모든 스레드의 필터가 걸기 전보다 많을 때만 걸렸다고 본다. 한 스레드라도 그대로거나 하나도 읽지 못했으면 아니다", () => {
  // 컨테이너 런타임의 필터 하나가 이미 있다.
  expect(everyThreadSealed([1, 1, 1], [2, 2, 2, 2])).toBe(true);
  expect(everyThreadSealed([0], [1])).toBe(true);
  expect(everyThreadSealed([1, 1, 1], [2, 1, 2])).toBe(false);
  expect(everyThreadSealed([1, 1], [1, 1])).toBe(false);
  expect(everyThreadSealed([1], [])).toBe(false);
  expect(everyThreadSealed([], [1])).toBe(false);
});

const outcome = (mode: "pretend" | "blind") => {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./seal-outcome.ts", import.meta.url)), mode], { encoding: "utf8", timeout: 30_000 });
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout);
};

test("필터 확인: 거는 호출이 성공을 답해도 필터 수가 늘지 않았으면 걸리지 않았다고 답한다", () => {
  expect(outcome("pretend")).toEqual({ sealed: false, added: 0 });
});

test("필터 확인: 필터 수를 읽지 못하면 걸리지 않았다고 답한다", () => {
  expect(outcome("blind")).toEqual({ sealed: false, added: 0 });
});
