// 병합된 배운 글의 줄. 표본(test/fixtures/learned-page.txt)은 지식 저장소의 검사가 쓰는 것과 바이트까지 같은 사본이다. 줄의 꼴을 바꾸면 그쪽과 함께 바꾼다.
import { expect, test } from "bun:test";
import { sentencesIn, withoutLines } from "../../../src/supervisor/learned/file-lines.ts";

const SAMPLE = await Bun.file(new URL("../../fixtures/learned-page.txt", import.meta.url)).text();
const [CRON, GREENHOUSE] = ["3f2b8c1e-5a47-4c0d-9b1e-7d2a6f4e8c90", "a1c4e7f0-2b3d-4e5f-8a9b-0c1d2e3f4a5b"] as const;
const TOP = SAMPLE.slice(0, SAMPLE.indexOf("- "));
const line = (sentence: string, { kind = "사실", grade = "관리자의 말", day = "2027-01-15", more = "", id = CRON as string } = {}) => `- ${sentence} (${kind}, ${grade}, ${day}${more}) <!-- ${id} -->\n`;

test("표본의 문장을 번호마다 글자 그대로 읽고, 준 번호의 줄만 빼며 남은 글은 바이트까지 그대로다", () => {
  expect([...sentencesIn(SAMPLE)!]).toEqual([
    [CRON, "크론잡은 5분 늦게 시작해도 정상이다."],
    [GREENHOUSE, "온실 알림은 습도가 90%를 넘을 때만 알린다."],
  ]);
  expect(withoutLines(SAMPLE, new Set())).toBe(SAMPLE);
  const kept = withoutLines(SAMPLE, new Set([CRON]));
  expect([kept.includes("크론잡"), SAMPLE.startsWith(TOP), [...sentencesIn(kept)!.keys()]]).toEqual([false, true, [GREENHOUSE]]);
  expect(withoutLines(SAMPLE, new Set([CRON, GREENHOUSE]))).toBe(TOP);
  expect(sentencesIn(TOP)).toEqual(new Map());
});

test("종류와 등급의 이름, 괄호와 이모지가 든 문장, 200자까지 읽는다", () => {
  for (const kind of ["사실", "운영 규칙", "일하는 방식", "추론한 원인"]) for (const grade of ["관리자의 말", "올리브가 정리한 말"]) expect(sentencesIn(TOP + line("가", { kind, grade }))?.get(CRON), kind + grade).toBe("가");
  for (const sentence of ["물통 (큰 것)은 선반에 둔다", "가".repeat(200), "🪴".repeat(200), "a (사실, 관리자의 말, 2027-01-01) b"]) expect(sentencesIn(TOP + line(sentence))?.get(CRON)).toBe(sentence);
});

test("한 줄이라도 꼴이 다르면 글 전체를 읽지 않는다", () => {
  const good = line("좋은 줄", { id: GREENHOUSE });
  const bad: Record<string, string> = {
    "번호 없는 줄": "- 손으로 더한 줄\n",
    "빈 줄": "\n",
    "0년": line("가", { day: "0000-01-01" }),
    "빈 문장": line(""),
    "201자": line("가".repeat(201)),
    "모르는 종류": line("가", { kind: "소문" }),
    "모르는 등급": line("가", { grade: "누군가의 말" }),
    "달력에 없는 날": line("가", { day: "2027-02-30" }),
    "13월": line("가", { day: "2027-13-01" }),
    "괄호가 든 경로": line("가", { more: ", 고칠 글: runbooks/a(b).md" }),
    "대문자 번호": line("가", { id: CRON.toUpperCase() }),
    "거듭된 번호": line("가", { id: GREENHOUSE }),
    "제어 문자": line("가\u0007나"),
    "줄 가름 글자": line("가\u2028나"),
    "CRLF": line("가").replace("\n", "\r\n"),
    // 앞 줄의 번호를 잃은 채 읽으면 그 문장을 가리지 못한다.
    "붙은 두 줄": line("앞 문장").trimEnd() + line("뒤 문장", { id: "00000000-0000-4000-8000-000000000001" }),
    "끝 줄바꿈 없음": line("가").trimEnd(),
  };
  for (const [name, text] of Object.entries(bad)) expect([name, sentencesIn(TOP + good + text)]).toEqual([name, null]);
  // 문장이 하나도 없어도 머리 뒤의 여분은 틀린 꼴이다. 빈 글로 읽으면 병합된 문장이 모두 지워진 것이 된다.
  for (const text of [`${TOP}\n`, `${TOP}  `, TOP.trimEnd(), "", TOP.replace("배운 것", "배운것") + good, good, `\ufeff${SAMPLE}`]) expect(sentencesIn(text)).toBeNull();
});
