// 병합된 배운 글(lessons/learned.md). 머리는 지식 저장소의 표본에서 가져오고 줄은 손으로 짓는다: 읽는 쪽의 함수를 쓰면 꼴이 틀려도 함께 틀린다.
import { readFileSync } from "node:fs";

const SAMPLE = readFileSync(new URL("../../fixtures/learned-page.txt", import.meta.url), "utf8");
const TOP = SAMPLE.slice(0, SAMPLE.indexOf("- "));

export const pageOf = (...lines: readonly (readonly [noteId: string, sentence: string])[]): string => TOP + lines.map(([noteId, sentence]) => `- ${sentence} (사실, 관리자의 말, 2027-01-15) <!-- ${noteId} -->\n`).join("");
