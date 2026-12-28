// 턴이 실패했거나 넣지 않은 말에 제어와 연결기가 낼 수 있는 글 전부를, 받는 두 쪽의 규칙으로 본다.
// 봇은 글의 머리로 실패를 알아보고 접수 표시(👀)를 거둔다. 시작 알림으로 읽으면 표시가 두 시간 남고, 보통 답으로 읽으면 ✅가 달린다.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { maskForPublic } from "../../src/supervisor/frontdoor/public-check.ts";
import { FIXED_NOTICES as NOTICES } from "./notices.ts";

// homelab-bot의 src/front-reactions.ts에 있는 replyKind의 표본이다. 봇이 자기 안내 글을 알아보는 갈래는 뺐다.
const WORK = "(?:조사|진단|점검|분석|변경|수정|작업|고치기|고치는 일|살펴보기)";
const STARTED = new RegExp(`${WORK}(?:를|을)?\\s*(?:막|바로|지금|방금)?\\s*시작(?:했|할게|하겠|합니다|해요)|${WORK}(?:를|을)\\s*맡(?:겼|길게)`);
const LONGEST = /길면\s*(?:약\s*)?\d+\s*분/;
const WORKING = /조사|진단|고치|변경/;
const NOT_ANSWERED = ["지금은 답하지 못했어요.", "지금은 답할 수 없어요."];
const reads = (text: string) => ({ failed: NOT_ANSWERED.some((head) => text.trim().startsWith(head)), start: STARTED.test(text) || (LONGEST.test(text) && WORKING.test(text)) });

test("실패를 알리는 글: 나갈 수 있는 글 전부를 봇이 실패로 읽고, 시작 알림의 꼴은 하나도 없다", () => {
  expect(reads("조사를 시작했어요. 길면 7분쯤 걸려요.")).toEqual({ failed: false, start: true });
  expect(NOTICES).toHaveLength(17);
  for (const notice of NOTICES) expect(reads(notice), notice).toEqual({ failed: true, start: false });
});

test("실패를 알리는 글: 제어와 연결기의 코드에 적힌 글은 모두 위 목록에 있다", () => {
  const written = ["src/session", "src/body"].flatMap((dir) =>
    (readdirSync(dir, { recursive: true }) as string[])
      .filter((path) => path.endsWith(".ts"))
      .flatMap((path) => readFileSync(`${dir}/${path}`, "utf8").split("\n"))
      .filter((line) => !line.trimStart().startsWith("//"))
      .flatMap((line) => [...line.matchAll(/["'`](지금은 답[^"'`$]*)/g)].map((match) => match[1]!)),
  );
  expect(written.length).toBeGreaterThan(0);
  for (const text of written) expect(NOTICES.some((notice) => notice.startsWith(text)), text).toBe(true);
});

test("실패를 알리는 글: 답 글을 가리는 판정이 한 글자도 바꾸지 않는다", () => {
  for (const notice of NOTICES) expect(maskForPublic(notice)).toBe(notice);
});
