// 실패한 턴 때문에 세션을 새로 여는 간격(src/session/failed-turns.ts)과 그 기록(src/session/store.ts의 reopens). 저장소는 실제 파일이다.
// 간격의 기대값은 정한 규칙 그대로 적는다: 바로 한 번, 10분, 30분, 그 뒤로는 1시간마다. 사용 한도는 10분부터다. 한 세션이 턴 둘을 마쳐야 처음으로 돌린다.
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FailedTurns } from "../../src/session/failed-turns.ts";
import { STOP_FAILURE_ERRORS } from "../../src/contract/v1/index.ts";
import { BLOCKED_NOTICE, WAITING_NOTICES } from "../../src/session/input.ts";
import { SessionStore } from "../../src/session/store.ts";
import type { StopFailure } from "../../src/session/turn-report.ts";
import { maskForPublic } from "../../src/supervisor/frontdoor/public-check.ts";
import { scratch } from "../executor/support.ts";

const MINUTE = 60_000;
const START = 1_800_000_000_000;

// 제어 프로세스 하나. 같은 폴더로 다시 부르면 다시 뜬 제어다.
async function control(dir: string, clock: { now: number }, write?: () => Promise<void>) {
  const now = () => clock.now;
  const store = await SessionStore.open(dir, { now });
  const opened = write === undefined ? store : { reopens: () => store.reopens(), saveReopens: () => write().then(() => true, () => false) };
  return new FailedTurns({ store: opened, now, log: () => undefined });
}

// 저장소 파일에 적힌 간격. 다시 뜬 제어가 읽을 값이다.
const written = (dir: string) => JSON.parse(readFileSync(join(dir, "session-reopens.json"), "utf8")) as { count: number; last_at: number };
async function settled(match: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !match(); i++) await Bun.sleep(10);
  expect(match()).toBe(true);
}

test("이어 받기: 서버의 일시 오류로 확인된 두 이름만 같은 세션이 다음 말을 받고, 나머지와 새 이름은 뒤에 마친 턴이 와도 받지 않는다", async () => {
  const clock = { now: START };
  const resumable = new Set<string>(["overloaded", "server_error"]);
  for (const error of [...STOP_FAILURE_ERRORS, "new_error_name" as StopFailure]) {
    const turns = await control(scratch("olive-failed-turns-"), clock);
    turns.ended(error);
    expect(turns.resumable, error).toBe(resumable.has(error));
    expect(turns.closed === null, error).toBe(resumable.has(error));
    expect(turns.mayReopen(), error).toBe(!resumable.has(error));
    for (const next of [null, "overloaded"] as const) turns.ended(next);
    expect(turns.closed === null, error).toBe(resumable.has(error));
  }
});

test("이어 받기: 넣으면 기억을 지우고, 넣지 않은 것이 확실하면 되살리되 그 사이 온 새 보고를 덮지 않는다", async () => {
  const turns = await control(scratch("olive-failed-turns-"), { now: START });
  turns.ended("server_error");
  const restore = turns.take();
  expect(turns.resumable).toBe(false);
  restore();
  expect(turns.resumable).toBe(true);
  const late = turns.take();
  turns.ended(null);
  late();
  expect(turns.resumable).toBe(false);
});

test("새로 열기의 간격: 사용 한도는 실패한 때부터 10분, 30분, 60분, 60분이고, 같은 보고가 거듭 와도 다시 재지 않는다", async () => {
  const dir = scratch("olive-failed-turns-");
  // 앞선 새로 열기가 오래전이어도 바로 열지 않는다.
  const clock = { now: START };
  const waits: number[] = [];
  for (let i = 0; i < 4; i++) {
    clock.now += 5 * 60 * MINUTE;
    const turns = await control(dir, clock);
    turns.ended("rate_limit");
    waits.push(turns.waitMs() / MINUTE);
    clock.now += 4 * MINUTE;
    turns.ended("rate_limit");
    expect(turns.waitMs() / MINUTE).toBe(waits[i]! - 4);
    clock.now += turns.waitMs();
    expect(turns.waitMs()).toBe(0);
    await turns.reserve();
  }
  expect(waits).toEqual([10, 30, 60, 60]);
});

test("새로 열기의 간격: 벽시계가 뒤로 가면 거듭 물어도, 제어가 다시 떠도 간격 하나만 기다린다", async () => {
  for (const error of ["authentication_failed", "rate_limit"] as const) {
    const dir = scratch("olive-failed-turns-");
    const clock = { now: START };
    const turns = await control(dir, clock);
    await turns.reserve();
    turns.ended(error);
    clock.now -= 24 * 60 * MINUTE;
    const delay = turns.waitMs();
    expect(delay).toBe((error === "rate_limit" ? 30 : 10) * MINUTE);
    clock.now += 4 * MINUTE;
    expect(turns.waitMs()).toBe(delay - 4 * MINUTE);
    if (error === "authentication_failed") {
      await settled(() => written(dir).last_at < START - MINUTE);
      expect((await control(dir, clock)).waitMs()).toBe(delay - 4 * MINUTE);
    }
    clock.now += delay - 4 * MINUTE;
    expect(turns.waitMs(), error).toBe(0);
  }
});

test("새로 열기의 간격: 0분, 10분, 30분, 60분, 60분이고 제어가 다시 떠도 이어지며, 한 세션이 턴 둘을 마친 뒤에만 처음으로 돌아간다", async () => {
  const dir = scratch("olive-failed-turns-");
  const clock = { now: START };
  const waits: number[] = [];
  for (let i = 0; i < 5; i++) {
    const turns = await control(dir, clock);
    waits.push(turns.waitMs() / MINUTE);
    clock.now += turns.waitMs();
    turns.ended("authentication_failed");
    expect(turns.waitMs()).toBe(0);
    expect(await turns.reserve()).toBe(true);
  }
  expect(waits).toEqual([0, 10, 30, 60, 60]);

  // 시간이 지나는 것만으로는 돌아가지 않는다: 하루 뒤에 열어도 그다음은 다시 60분이다.
  clock.now += 24 * 60 * MINUTE;
  const later = await control(dir, clock);
  expect(later.waitMs()).toBe(0);
  await later.reserve();
  expect(later.waitMs()).toBe(60 * MINUTE);

  // 하나만 마친 것으로는 다음 말까지 받는 세션인지 모른다.
  later.ended(null);
  expect((await control(dir, clock)).waitMs()).toBe(60 * MINUTE);
  later.ended("server_error");
  later.ended(null);
  await settled(() => written(dir).count === 0);
  expect((await control(dir, clock)).waitMs()).toBe(0);
});

test("새로 열기의 간격: 기록을 읽지 못해도 저장소는 열리고 가장 긴 간격으로 보며, 적지 못하면 열지 않는다", async () => {
  const clock = { now: START };
  for (const broken of ["{", JSON.stringify({ count: -1, last_at: 0 }), JSON.stringify({ count: 0 })]) {
    const dir = scratch("olive-failed-turns-");
    await SessionStore.open(dir);
    writeFileSync(join(dir, "session-reopens.json"), broken);
    expect((await control(dir, clock)).waitMs(), broken).toBe(60 * MINUTE);
  }
  const unwritable = await control(scratch("olive-failed-turns-"), clock, () => Promise.reject(new Error("ENOSPC")));
  unwritable.ended("authentication_failed");
  expect(await unwritable.reserve()).toBe(false);
});

test("넣지 않은 말에 내는 글: 봇의 공개 검사를 지나고, 지금 답할 수 없으며 다시 보내 달라고 말한다", () => {
  expect(WAITING_NOTICES.limit).toContain("모델 사용이 제한돼 있어요");
  for (const text of [...Object.values(WAITING_NOTICES), BLOCKED_NOTICE]) {
    expect(maskForPublic(text)).toBe(text);
    expect(text).toStartWith("지금은 답할 수 없어요.");
    expect(text).toContain("다시 보내 주세요");
  }
});
