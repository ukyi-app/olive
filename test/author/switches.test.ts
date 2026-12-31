import { expect, test } from "bun:test";
import { switchesFrom } from "../../src/author/switches.ts";

const PLAIN = { ok: true, switches: { stopTokens: null, gitNotes: true } } as const;

test("없거나 빈 글이면 꺼진 것이고, 둘은 서로 기대지 않는다", () => {
  for (const env of [{}, { OLIVE_AUTHOR_STOP_TOKENS: "" }, { OLIVE_AUTHOR_GIT_NOTES: "" }, { OLIVE_AUTHOR_STOP_TOKENS: "", OLIVE_AUTHOR_GIT_NOTES: "on" }]) expect(switchesFrom(env)).toEqual(PLAIN);
  expect(switchesFrom({ OLIVE_AUTHOR_STOP_TOKENS: "1" })).toEqual({ ok: true, switches: { stopTokens: 1, gitNotes: true } });
  expect(switchesFrom({ OLIVE_AUTHOR_STOP_TOKENS: "9007199254740991" })).toEqual({ ok: true, switches: { stopTokens: 9_007_199_254_740_991, gitNotes: true } });
  expect(switchesFrom({ OLIVE_AUTHOR_GIT_NOTES: "off" })).toEqual({ ok: true, switches: { stopTokens: null, gitNotes: false } });
});

test("틀린 값은 꺼진 것으로 읽지 않고 이름으로 거절한다", () => {
  for (const value of ["0", "01", "-1", "+1", " 1", "1 ", "1\n", "1e5", "1.0", "1,000", "0x10", "9007199254740992", "9007199254740993", "9".repeat(400), "off", "무제한", "１"]) {
    expect([value, switchesFrom({ OLIVE_AUTHOR_STOP_TOKENS: value })]).toEqual([value, { ok: false, name: "OLIVE_AUTHOR_STOP_TOKENS" }]);
  }
  for (const value of ["true", "false", "ON", "Off", "0", " off", "off\n"]) {
    expect([value, switchesFrom({ OLIVE_AUTHOR_GIT_NOTES: value })]).toEqual([value, { ok: false, name: "OLIVE_AUTHOR_GIT_NOTES" }]);
  }
});
