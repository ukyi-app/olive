// 실패한 턴 때문에 세션을 새로 여는 간격(src/session/failed-turns.ts)과 그 기록(src/session/store.ts의 reopens). 저장소는 실제 파일이다.
// 간격의 기대값은 정한 규칙 그대로 적는다: 바로 한 번, 10분, 30분, 그 뒤로는 1시간마다. 모델이 마친 턴만 처음으로 돌린다.
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FailedTurns } from "../../src/session/failed-turns.ts";
import { WAITING_NOTICES } from "../../src/session/input.ts";
import { SessionStore } from "../../src/session/store.ts";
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

test("새로 열기의 간격: 0분, 10분, 30분, 60분, 60분이고 제어가 다시 떠도 이어지며, 모델이 턴을 마친 뒤에만 처음으로 돌아간다", async () => {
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
  // 벽시계가 뒤로 가도 간격 하나보다 길게 기다리지 않는다.
  clock.now -= 24 * 60 * MINUTE;
  expect(later.waitMs()).toBe(60 * MINUTE);

  later.ended(null);
  for (let i = 0; i < 100 && later.waitMs() !== 0; i++) await Bun.sleep(10);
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

test("새 세션을 기다리는 동안의 글: 봇의 공개 검사를 지나고, 지금 답할 수 없으며 다시 보내 달라고 말한다", () => {
  for (const text of Object.values(WAITING_NOTICES)) {
    expect(maskForPublic(text)).toBe(text);
    expect(text).toStartWith("지금은 답할 수 없어요.");
    expect(text).toContain("다시 보내 주세요");
  }
});
