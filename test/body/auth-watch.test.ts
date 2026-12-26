// 모델 인증 확인(src/body/auth-watch.ts)의 판정과 읽기. 줄의 예문은 실제 Claude Code 2.1.348·2.1.358을 가짜 토큰과 가짜 API로 띄워 받은 디버그
// 로그에서 옮겼다(파일 경로만 바꿨다). 기대값의 근거: 끊김은 401이 이어서 두 차례이고, 두 요청은 저마다 한 시간에 한 번 나간다.
import { expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUTH_WATCH, type AuthReading, AuthRecord, type GrownRead, readAuthLine, readGrown, watchAuth } from "../../src/body/auth-watch.ts";
import { scratch } from "../executor/support.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.parse("2026-12-25T20:49:56.682Z");
const line = (ms: number, text: string) => `${new Date(T0 + ms).toISOString()} [DEBUG] ${text}`;

const OK_POLICY = "Policy limits: Fetched successfully";
const OK_SETTINGS = "Remote settings: Fetched successfully";
const policyFailed = (kind: string, why: string) => `Policy limits: fetch failed (${kind}) from api.anthropic.com \u2014 ${why}`;
const P401 = policyFailed("auth 401", "Request failed with status code 401");
const S401 = "Remote settings: Fetch attempt failed (http_401)";
const P500 = policyFailed("http 500", "Request failed with status code 500");
const S500 = "Remote settings: Fetch attempt failed (http_5xx/500)";
const P403 = policyFailed("auth 403", "Request failed with status code 403");
const S403 = "Remote settings: Fetch attempt failed (http_403)";

// [뜬 뒤 ms, 줄]을 차례로 넣은 뒤의 줄 하나.
function after(...lines: [number, string][]): string {
  const record = new AuthRecord(AUTH_WATCH);
  for (const [ms, text] of lines) {
    const reading = readAuthLine(line(ms, text));
    if (reading !== null) record.take(reading);
  }
  return record.line();
}

test("인증 확인의 줄: 정상(새로 받음, 304, 설정 없음), 401, 403, 5xx, 망 오류, 그 밖의 실패를 가른다", () => {
  const cases: [string, AuthReading["check"], AuthReading["result"]][] = [
    [OK_POLICY, "policy", "성공"],
    ["Policy limits: Using cached restrictions (304)", "policy", "성공"],
    [OK_SETTINGS, "settings", "성공"],
    ["Remote settings: Using cached settings (304)", "settings", "성공"],
    ["Remote settings: No settings found (404)", "settings", "성공"],
    [P401, "policy", "401"],
    [S401, "settings", "401"],
    [P403, "policy", "403"],
    [S403, "settings", "403"],
    [P500, "policy", "5xx"],
    [S500, "settings", "5xx"],
    [policyFailed("http", "proxy refused the connection"), "policy", "망 오류"],
    ["Remote settings: Fetch attempt failed (unknown_error)", "settings", "망 오류"],
    [policyFailed("http 429", "Request failed with status code 429"), "policy", "그 밖의 실패"],
    ["Remote settings: Fetch attempt failed (http_4xx/429)", "settings", "그 밖의 실패"],
  ];
  for (const [text, check, result] of cases) expect(readAuthLine(line(0, text)), text).toEqual({ check, result, at: T0 });
});

test("인증 확인의 줄: 결과가 아닌 줄, 잘린 줄, 모르는 꼴은 버린다", () => {
  const whole = line(0, P401);
  const others = [
    line(0, "Policy limits: Saved to /b/run/home/.claude/policy-limits.json"),
    line(0, "Policy limits: Using stale cache after fetch failure"),
    line(0, "Policy limits: Retry 1/5 after 575ms"),
    line(0, "Remote settings: Using stale cache after fetch failure (http_401)"),
    line(0, "Remote settings: Fetch failed (http_401) and no cached settings"),
    line(0, "Remote settings: Changed during background poll"),
    // 잘린 줄: 앞이 없거나 뒤가 없다.
    whole.slice(10),
    whole.slice(0, whole.indexOf("401") + 3),
    line(0, OK_POLICY).slice(0, -3),
    line(0, S401).slice(0, -1),
    // 모르는 꼴
    P401,
    line(0, "Policy limits: request rejected with 401"),
    line(0, "Policy: fetch failed (auth 401) from api.anthropic.com"),
    line(0, "API: 401 authentication_error"),
    `2026-99-99T99:99:99.999Z [DEBUG] ${P401}`,
    "",
  ];
  for (const text of others) expect(readAuthLine(text), text).toBeNull();
});

test("인증 확인의 판정: 뜨자마자 같은 순간에 온 401 넷은 한 차례(의심)이고, 한 시간 뒤의 401에 끊김이며, 새 성공에 정상으로 돌아온다", () => {
  const start: [number, string][] = [[0, S401], [3, P401], [18, P401], [20, S401]];
  expect(after(...start)).toBe("모델 인증 확인: 의심(이어진 401 1차례, 정책 401, 설정 401)");
  const second: [number, string][] = [...start, [57 * MINUTE, S401]];
  expect(after(...second)).toBe("모델 인증 확인: 끊김(이어진 401 2차례, 정책 401, 설정 401)");
  expect(after(...second, [58 * MINUTE, OK_POLICY])).toBe("모델 인증 확인: 정상(이어진 401 0차례, 정책 성공, 설정 401)");
});

test("인증 확인의 판정: 두 요청이 얼마나 떨어져 나가든 끊긴 뒤 두 시간 안에 끊김이 되고, 30분 안에 끝난 서버의 잘못은 끊김이 되지 않는다", () => {
  for (let apart = 0; apart < 60; apart++) {
    const polls = Array.from({ length: 5 }, (_, hour) => [[hour * HOUR, "policy"], [hour * HOUR + apart * MINUTE, "settings"]] as [number, "policy" | "settings"][]).flat().sort((a, b) => a[0] - b[0]);
    // 끊기는 때를 1분씩 옮긴다.
    for (let cut = 1; cut <= 60; cut++) {
      const permanent = new AuthRecord(AUTH_WATCH);
      const brief = new AuthRecord(AUTH_WATCH);
      let noticed = Infinity;
      for (const [ms, check] of polls) {
        permanent.take({ check, at: T0 + ms, result: ms >= cut * MINUTE ? "401" : "성공" });
        brief.take({ check, at: T0 + ms, result: ms >= cut * MINUTE && ms < (cut + 30) * MINUTE ? "401" : "성공" });
        if (permanent.verdict === "끊김") noticed = Math.min(noticed, ms - cut * MINUTE);
        expect(brief.verdict, `간격 ${apart}분, 시작 ${cut}분`).not.toBe("끊김");
      }
      expect(noticed, `간격 ${apart}분, 끊김 ${cut}분`).toBeLessThanOrEqual(2 * HOUR);
    }
  }
});

test("인증 확인의 판정: 한 요청만 늘 401이고 다른 요청이 성공하면 끊김이 아니다", () => {
  const record = new AuthRecord(AUTH_WATCH);
  for (let hour = 0; hour < 24; hour++) {
    record.take({ check: "policy", result: "401", at: T0 + hour * HOUR });
    expect(record.verdict).not.toBe("끊김");
    record.take({ check: "settings", result: "성공", at: T0 + hour * HOUR + 5 * MINUTE });
    expect(record.verdict).toBe("정상");
  }
});

test("인증 확인의 판정: 403, 5xx, 망 오류는 몇 번이 이어져도 끊김이 아니라 모름이고, 두 401 사이에 끼어도 센 것을 지우지 않는다", () => {
  for (const [policy, settings, name] of [[P403, S403, "403"], [P500, S500, "5xx"]] as const) {
    const many = Array.from({ length: 5 }, (_, hour) => [[hour * HOUR, policy], [hour * HOUR + MINUTE, settings]] as [number, string][]).flat();
    expect(after(...many)).toBe(`모델 인증 확인: 모름(이어진 401 0차례, 정책 ${name}, 설정 ${name})`);
  }
  expect(after([0, P401], [MINUTE, S403], [HOUR, P401])).toBe("모델 인증 확인: 끊김(이어진 401 2차례, 정책 401, 설정 403)");
});

test("인증 확인의 판정: 401 한 차례 뒤 두 요청의 마지막 결과가 모두 판정할 수 없는 것이면 모름이고, 센 수는 남아 다음 401에 끊김이 된다", () => {
  const start: [number, string][] = [[0, P401], [250, S401], [HOUR, P403]];
  expect(after(...start)).toBe("모델 인증 확인: 의심(이어진 401 1차례, 정책 403, 설정 401)");
  const lost: [number, string][] = [...start, [HOUR + 250, S500]];
  expect(after(...lost)).toBe("모델 인증 확인: 모름(이어진 401 1차례, 정책 403, 설정 5xx)");
  expect(after(...lost, [2 * HOUR, P500], [2 * HOUR + 250, S403])).toBe("모델 인증 확인: 모름(이어진 401 1차례, 정책 5xx, 설정 403)");
  expect(after(...lost, [2 * HOUR, P401])).toBe("모델 인증 확인: 끊김(이어진 401 2차례, 정책 401, 설정 5xx)");
  expect(after(...lost, [2 * HOUR, OK_POLICY])).toBe("모델 인증 확인: 정상(이어진 401 0차례, 정책 성공, 설정 5xx)");
  // 401 앞의 성공이 마지막 결과로 남아 있으면 아직 의심이다.
  expect(after([0, OK_SETTINGS], [250, P401], [HOUR, P403])).toBe("모델 인증 확인: 의심(이어진 401 1차례, 정책 403, 설정 성공)");
  // 두 번 센 끊김은 판정할 수 없는 결과가 이어져도 그대로다.
  expect(after([0, P401], [HOUR, P401], [2 * HOUR, P403], [2 * HOUR + 250, S403])).toBe("모델 인증 확인: 끊김(이어진 401 2차례, 정책 403, 설정 403)");
});

// 손으로 돌리는 시계 위의 감시. read를 주지 않으면 실제 파일을 읽는다. fails가 참인 줄은 로그가 받은 뒤 던진다.
function watching(read: (offset: number) => Promise<GrownRead>, fails: (text: string) => boolean = () => false) {
  const logs: string[] = [];
  let fire: (() => void) | null = null;
  const watch = watchAuth({
    path: "/unused",
    timing: AUTH_WATCH,
    setTimer: (ms, next) => {
      expect(ms).toBe(AUTH_WATCH.everyMs);
      fire = next;
      return () => (fire = null);
    },
    log: (text) => {
      logs.push(text);
      if (fails(text)) throw new Error("주입한 로그 실패");
    },
    read: (_path, offset) => read(offset),
  });
  const run = async (ms: number) => {
    for (let passed = 0; passed < ms; passed += AUTH_WATCH.everyMs) {
      const now = fire as (() => void) | null;
      fire = null;
      now?.();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }
  };
  return { logs, watch, run };
}

const UNKNOWN = "모델 인증 확인: 모름(이어진 401 0차례, 정책 모름, 설정 모름)";

test("인증 감시: 결과가 온 차례에만 내고, 아는 줄이 세 시간 없으면 세 시간마다 모름 한 줄이다. 끊김이던 것도 모름이 된다", async () => {
  const batches: string[][] = [[line(0, S401), line(0, P401)], [], [line(HOUR, P401)], [line(HOUR + MINUTE, "Policy limits: 꼴이 바뀐 401 줄")]];
  let offset = 0;
  const w = watching(async (from) => {
    expect(from).toBe(offset);
    return { kind: "read", lines: batches.shift() ?? [], offset: ++offset };
  });
  await w.run(4 * MINUTE);
  expect(w.logs).toEqual(["모델 인증 확인: 의심(이어진 401 1차례, 정책 401, 설정 401)", "모델 인증 확인: 끊김(이어진 401 2차례, 정책 401, 설정 401)"]);
  await w.run(3 * HOUR - 2 * MINUTE);
  expect(w.logs).toHaveLength(2);
  await w.run(MINUTE);
  expect(w.logs.slice(2)).toEqual([UNKNOWN]);
  await w.run(3 * HOUR);
  expect(w.logs.slice(2)).toEqual([UNKNOWN, UNKNOWN]);
});

// 정책이 먼저 온 시간과 설정이 먼저 온 시간. 둘째 시간의 두 줄 사이에 읽기가 낀다.
const FIRST_HOUR = [line(0, OK_POLICY), line(250, S401)];
const SECOND_HOUR = line(HOUR, S401);
const SUSPECT = "모델 인증 확인: 의심(이어진 401 1차례, 정책 성공, 설정 401)";
const LOST = "모델 인증 확인: 끊김(이어진 401 2차례, 정책 성공, 설정 401)";
const HEALTHY = "모델 인증 확인: 정상(이어진 401 0차례, 정책 성공, 설정 모름)";

test("인증 감시: 한 요청이 매번 성공하면 두 요청의 차례가 바뀌고 그 사이에 읽어도 끊김을 알리지 않는다", async () => {
  const batches = [FIRST_HOUR, [SECOND_HOUR], [line(HOUR + 250, OK_POLICY)]];
  const w = watching(async () => ({ kind: "read", lines: batches.shift() ?? [], offset: 0 }));
  await w.run(6 * MINUTE);
  expect(w.logs).toEqual([HEALTHY, SUSPECT, SUSPECT, "모델 인증 확인: 정상(이어진 401 0차례, 정책 성공, 설정 401)"]);
});

test("인증 감시: 끊김 뒤 한 차례에 성공과 401이 함께 오면 차례가 어느 쪽이든 정상 줄이 남고, 앞 차례의 성공으로는 정상 줄을 내지 않는다", async () => {
  const broken = [[line(0, P401), line(250, S401)], [line(HOUR, P401)]];
  const BROKEN = ["모델 인증 확인: 의심(이어진 401 1차례, 정책 401, 설정 401)", "모델 인증 확인: 끊김(이어진 401 2차례, 정책 401, 설정 401)"];
  const BACK = "모델 인증 확인: 정상(이어진 401 0차례, 정책 성공, 설정 401)";
  const from = async (...later: string[][]) => {
    const batches = [...broken, ...later];
    const w = watching(async () => ({ kind: "read", lines: batches.shift() ?? [], offset: 0 }));
    await w.run((batches.length + 2) * MINUTE);
    expect(w.logs.slice(0, 2)).toEqual(BROKEN);
    return w.logs.slice(2);
  };
  const okThen401 = (hour: number) => [line(hour * HOUR, OK_POLICY), line(hour * HOUR + 250, S401)];
  expect(await from(okThen401(2)), "성공 뒤 401").toEqual([BACK, SUSPECT]);
  expect(await from([line(2 * HOUR, S401), line(2 * HOUR + 250, OK_POLICY)]), "401 뒤 성공").toEqual([BACK]);
  // 401을 센 수가 정상 줄 때문에 지워지지 않는다: 다음 차례에 성공이 없으면 다시 끊김이다.
  expect(await from(okThen401(2), [line(3 * HOUR, S401)]), "성공이 멎음").toEqual([BACK, SUSPECT, SUSPECT, LOST]);
  // 성공 뒤 판정할 수 없는 결과로 끝난 차례도 같다.
  expect(await from([...okThen401(2), line(3 * HOUR, P403), line(3 * HOUR + 250, S403)]), "모름으로 끝남").toEqual([
    BACK,
    "모델 인증 확인: 모름(이어진 401 1차례, 정책 403, 설정 403)",
  ]);
  // 성공보다 뒤에 두 차례를 센 끊김이면 그 차례의 마지막 판정만 낸다.
  expect(await from([line(2 * HOUR, OK_POLICY), line(2 * HOUR + 250, P401), line(3 * HOUR, S401)]), "다시 끊김").toEqual([
    "모델 인증 확인: 끊김(이어진 401 2차례, 정책 401, 설정 401)",
  ]);
});

test("인증 감시: 밀린 기록에서 성공 뒤 401을 두 차례 읽었으면, 둘째를 아직 세지 않은 의심이어도 정상 줄을 내지 않는다", async () => {
  // 0분과 60분에 끊기고, 120분부터 읽지 못하다가 181분에 밀린 줄을 한꺼번에 읽는다.
  const late = [line(2 * HOUR, OK_POLICY), line(2 * HOUR + 600, S401), line(3 * HOUR, S401), line(3 * HOUR + 600, P403)];
  let minute = -1;
  const w = watching(async () => {
    minute += 1;
    if (minute >= 120 && minute < 181) return { kind: "failed" };
    const lines = minute === 0 || minute === 60 ? [line(minute * MINUTE, P401), line(minute * MINUTE, S401)] : minute === 181 ? late : [];
    return { kind: "read", lines, offset: 0 };
  });
  await w.run(181 * MINUTE);
  expect(w.logs.at(-2)).toBe("모델 인증 확인: 끊김(이어진 401 2차례, 정책 401, 설정 401)");
  const before = w.logs.length;
  await w.run(2 * MINUTE);
  expect(w.logs.slice(before)).toEqual([
    "모델 인증 확인: 의심(이어진 401 1차례, 정책 403, 설정 401)",
    "모델 인증 확인: 끊김(이어진 401 2차례, 정책 403, 설정 401)",
  ]);
});

// 기대값은 결과열만 보고 정한다: 마지막 성공 뒤의 401을, 한 차례가 시작된 때부터 30분 안의 것은 묶어 센다.
function refusalsSinceSuccess(history: readonly (readonly [number, string])[]): number {
  let rounds = 0;
  let began = -Infinity;
  for (const [ms, text] of history.slice(history.findLastIndex(([, text]) => text === OK_POLICY || text === OK_SETTINGS) + 1)) {
    if ((text !== P401 && text !== S401) || ms - began < 30 * MINUTE) continue;
    rounds += 1;
    began = ms;
  }
  return rounds;
}

test("인증 감시: 한 차례에 읽는 결과 넷까지의 모든 차례에서, 마지막 성공 뒤 401이 두 차례면 정상 줄이 없고 다음 읽기까지 끊김이며, 아니면 이번 성공의 정상 줄이 하나다", async () => {
  type Seen = readonly [number, string];
  // 앞 읽기들이 남긴 상태: 끊김, 의심, 둘째 401을 아직 세지 않음, 정상.
  const earlier: Record<string, Seen[][]> = {
    끊김: [[[0, P401], [250, S401]], [[HOUR, P401]]],
    의심: [[[0, OK_POLICY], [250, S401]]],
    보류: [[[0, OK_POLICY], [250, S401]], [[HOUR, S401]]],
    정상: [[[0, OK_POLICY], [250, OK_SETTINGS]]],
  };
  let batches: Seen[][] = [[]];
  let cases = 0;
  const wrong: string[] = [];
  for (let length = 1; length <= 4; length += 1) {
    batches = batches.flatMap((batch) =>
      (batch.length === 0 ? [0] : [250, 20 * MINUTE, HOUR]).flatMap((gap) => [OK_POLICY, OK_SETTINGS, P401, S401, P403, S500].map((text): Seen[] => [...batch, [(batch.at(-1)?.[0] ?? 2 * HOUR) + gap, text]])),
    );
    for (const [name, before] of Object.entries(earlier)) {
      for (const batch of batches) {
        const reads = [...before, batch];
        const w = watching(async () => ({ kind: "read", lines: (reads.shift() ?? []).map(([ms, text]) => line(ms, text)), offset: 0 }));
        await w.run(before.length * MINUTE);
        const known = w.logs.length;
        await w.run(MINUTE);
        const healthy = w.logs.slice(known).filter((text) => text.startsWith("모델 인증 확인: 정상(")).length;
        await w.run(MINUTE);
        const lost = w.logs.at(-1)!.startsWith("모델 인증 확인: 끊김(");
        const rounds = refusalsSinceSuccess([...before.flat(), ...batch]);
        const fresh = batch.some(([, text]) => text === OK_POLICY || text === OK_SETTINGS);
        const expected = rounds >= 2 || (!fresh && rounds > 0) ? 0 : 1;
        // 새 성공도 401도 없는 차례는 앞의 정상이 이어지는지만 다르고, 아래의 끊김 여부로 본다.
        if ((healthy !== expected && (fresh || rounds > 0)) || lost !== rounds >= 2) {
          wrong.push(`${name} 뒤 ${batch.map(([ms, text]) => `${(ms - 2 * HOUR) / MINUTE}분 ${text.slice(0, 40)}`).join(", ")}: 정상 ${healthy}줄, 끊김 ${lost}, 401 ${rounds}차례`);
        }
        cases += 1;
      }
    }
  }
  expect(cases).toBe(4 * (6 + 6 * 18 + 6 * 18 ** 2 + 6 * 18 ** 3));
  expect(wrong.slice(0, 5), `${cases}개 가운데 ${wrong.length}개`).toEqual([]);
}, 120_000);

test("인증 감시: 로그가 던져도 그 뒤의 줄과 다음 차례의 판정을 그대로 낸다", async () => {
  const seen = async (fails: (text: string) => boolean) => {
    const batches: GrownRead[] = [
      { kind: "failed" },
      { kind: "read", lines: FIRST_HOUR, offset: 0 },
      { kind: "read", lines: [SECOND_HOUR], offset: 0 },
    ];
    const w = watching(async () => batches.shift() ?? { kind: "read", lines: [], offset: 0 }, fails);
    await w.run(4 * HOUR);
    return w.logs;
  };
  const expected = ["모델 인증 확인의 기록을 읽지 못했다. 다시 본다", HEALTHY, SUSPECT, SUSPECT, LOST, UNKNOWN];
  expect(await seen(() => false)).toEqual(expected);
  expect(await seen((text) => text === HEALTHY), "정상 줄만").toEqual(expected);
  expect(await seen(() => true), "모든 줄").toEqual(expected);
});

test("인증 감시: 앞서 성공한 요청의 줄이 더 오지 않으면 한 번 더 읽은 뒤 끊김을 한 번 알린다. 읽지 못하거나 읽기가 돌아오지 않아도 같다", async () => {
  const nexts: [string, () => Promise<GrownRead>, number][] = [
    ["새 줄 없음", async () => ({ kind: "read", lines: [], offset: 0 }), 3],
    ["읽지 못함", async () => ({ kind: "absent" }), 3],
    ["돌아오지 않음", () => new Promise(() => {}), 4],
  ];
  for (const [name, next, minutes] of nexts) {
    const batches = [FIRST_HOUR, [SECOND_HOUR]];
    const w = watching(async () => (batches.length > 0 ? { kind: "read", lines: batches.shift()!, offset: 0 } : next()));
    await w.run((minutes - 1) * MINUTE);
    expect(w.logs, name).toEqual([HEALTHY, SUSPECT, SUSPECT]);
    await w.run(MINUTE);
    expect(w.logs, name).toEqual([HEALTHY, SUSPECT, SUSPECT, LOST]);
    await w.run(HOUR);
    expect(w.logs, name).toHaveLength(4);
  }
});

test("인증 감시: 한 요청의 줄만 끊기면 그 요청만 모름이 된다", async () => {
  let hour = 0;
  let minute = 0;
  const w = watching(async () => ({ kind: "read", lines: minute++ % 60 === 0 ? [line(hour++ * HOUR, OK_POLICY), ...(hour === 1 ? [line(0, OK_SETTINGS)] : [])] : [], offset: 0 }));
  await w.run(4 * HOUR);
  expect(w.logs[0]).toBe("모델 인증 확인: 정상(이어진 401 0차례, 정책 성공, 설정 성공)");
  expect(w.logs.at(-1)).toBe("모델 인증 확인: 정상(이어진 401 0차례, 정책 성공, 설정 모름)");
});

test("인증 감시: 읽지 못하면 한 번만 알리고 다시 보며, 돌아오지 않는 읽기에는 겹쳐 읽지 않고 모름은 그대로 센다", async () => {
  const kinds: GrownRead[] = [{ kind: "absent" }, { kind: "failed" }, { kind: "failed" }, { kind: "read", lines: [line(0, OK_POLICY)], offset: 1 }];
  const failing = watching(async () => kinds.shift() ?? { kind: "absent" });
  await failing.run(5 * MINUTE);
  expect(failing.logs).toEqual(["모델 인증 확인의 기록을 읽지 못했다. 다시 본다", "모델 인증 확인: 정상(이어진 401 0차례, 정책 성공, 설정 모름)"]);
  let reads = 0;
  const stuck = watching(() => (reads++, new Promise(() => {})));
  await stuck.run(3 * HOUR);
  expect(reads).toBe(1);
  expect(stuck.logs).toEqual([UNKNOWN]);
});

test("인증 감시: 그만두면 돌고 있던 읽기의 결과도 버리고 더 읽지 않는다", async () => {
  let finish: (got: GrownRead) => void = () => {};
  let reads = 0;
  const w = watching(() => (reads++, new Promise((resolve) => (finish = resolve))));
  await w.run(MINUTE);
  w.watch.cancel();
  finish({ kind: "read", lines: [line(0, P401)], offset: 1 });
  await w.run(4 * HOUR);
  expect(reads).toBe(1);
  expect(w.logs).toEqual([]);
});

test("기록 읽기: 늘어난 만큼만 읽고, 끝나지 않은 줄은 마저 온 뒤에 한 번 읽는다", async () => {
  const path = join(scratch("olive-auth-"), "auth-check.log");
  expect(await readGrown(path, 0, AUTH_WATCH)).toEqual({ kind: "absent" });
  writeFileSync(path, "하나\n둘\n셋의 앞");
  const first = (await readGrown(path, 0, AUTH_WATCH)) as Extract<GrownRead, { kind: "read" }>;
  expect(first.lines).toEqual(["하나", "둘"]);
  appendFileSync(path, " 셋의 뒤\n");
  const second = (await readGrown(path, first.offset, AUTH_WATCH)) as Extract<GrownRead, { kind: "read" }>;
  expect(second.lines).toEqual(["셋의 앞 셋의 뒤"]);
  expect(await readGrown(path, second.offset, AUTH_WATCH)).toEqual({ kind: "read", lines: [], offset: second.offset });
  // 다른 쪽이 비운 파일은 처음부터 읽는다.
  writeFileSync(path, "새 줄\n");
  expect((await readGrown(path, second.offset, AUTH_WATCH)) as unknown).toMatchObject({ lines: ["새 줄"] });
});

test("기록 읽기: 상한을 넘으면 끝부분만 읽고 비우며, 그 뒤 이어 쓴 줄은 처음부터 읽힌다", async () => {
  const path = join(scratch("olive-auth-"), "auth-check.log");
  writeFileSync(path, `${"x".repeat(99)}\n`.repeat(AUTH_WATCH.maxBytes / 100 + 1) + "마지막\n");
  const got = (await readGrown(path, 0, AUTH_WATCH)) as Extract<GrownRead, { kind: "read" }>;
  expect(got.lines.at(-1)).toBe("마지막");
  expect(got.lines.join("\n").length).toBeLessThanOrEqual(AUTH_WATCH.readBytes);
  expect(got.offset).toBe(0);
  expect(statSync(path).size).toBe(0);
  appendFileSync(path, "다음\n");
  expect(readFileSync(path, "utf8")).toBe("다음\n");
  expect((await readGrown(path, got.offset, AUTH_WATCH)) as unknown).toMatchObject({ lines: ["다음"] });
});

test("기록 읽기: 권한 없음, 링크, 폴더, 파이프는 멈추지 않고 실패로 돌려준다", async () => {
  const root = scratch("olive-auth-");
  const at = (name: string) => join(root, name);
  writeFileSync(at("closed"), "줄\n");
  symlinkSync(at("closed"), at("link"));
  chmodSync(at("closed"), 0o000);
  mkdirSync(at("dir"));
  expect(Bun.spawnSync(["mkfifo", at("pipe")]).exitCode).toBe(0);
  // 이미지의 test 단계는 root로 돌아 권한이 막지 못한다. 그때는 읽힌다.
  expect(await readGrown(at("closed"), 0, AUTH_WATCH), "closed").toEqual(process.getuid!() === 0 ? { kind: "read", lines: ["줄"], offset: 4 } : { kind: "failed" });
  for (const name of ["link", "dir", "pipe"]) expect(await readGrown(at(name), 0, AUTH_WATCH), name).toEqual({ kind: "failed" });
});
