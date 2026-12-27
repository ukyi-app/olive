import { expect, test } from "bun:test";
import { echoesCredential } from "../../src/claude/credential-echo.ts";

const TOKEN = "sk-ant-oat01-ECHO-not-a-real-token-mQ7x2Vb9Lk4Tz8Rm";
const PIECE = TOKEN.slice(-16);
const inside = (mark: string) => PIECE.match(/.{1,5}/g)!.join(mark);

test("자격의 16자 조각은 떼이거나 빈칸이 될 글자를 끼워도 찾는다", () => {
  for (const mark of ["", " ", "\n", "\u2028", "\u0001", "\u200b", "\u2060\ufe0f", "\u3164", "\u202e", "\u001b[0m"]) expect([mark, echoesCredential([`값은 ${inside(mark)} 이다`], TOKEN)]).toEqual([mark, true]);
  expect(echoesCredential([PIECE.slice(0, 8), PIECE.slice(8)], TOKEN)).toBe(true);
  // 색 이스케이프로 읽히는 머리가 조각의 첫 글자(m)를 먹어도 찾는다.
  expect(echoesCredential([`\u001b[${PIECE}`], TOKEN)).toBe(true);
});

test("조각이 아닌 글은 걸리지 않는다", () => {
  for (const text of [PIECE.slice(1), TOKEN.slice(0, 15), `${PIECE.slice(0, 8)}과 ${PIECE.slice(8)}`, [...PIECE].reverse().join("")]) expect([text, echoesCredential([text], TOKEN)]).toEqual([text, false]);
});
