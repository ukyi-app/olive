// 현관 기록(봇이 quoted 맨 앞에 붙이는 앞 대화와 경보)의 표본을 올리브의 실제 검사와 본체 지시에 대조한다. 표본은 봇 저장소가 사본으로 두고 제가 만든
// 글과 견준다. 모델이 지시를 따르는지는 여기서 보지 못한다.
import { expect, test } from "bun:test";
import { BODY_INSTRUCTION } from "../../src/body/config.ts";
import { RESULT_MARKS, THREAD_RECORD } from "../../src/body/marks.ts";
import { SOURCE_MAX_BYTES, SOURCE_QUOTED_MAX } from "../../src/contract/v2/limits.ts";
import { isInputContent } from "../../src/contract/v2/sources.ts";
import { sendRequest } from "../../src/session/body-port.ts";
import { readText } from "../files.ts";

interface Sample {
  readonly name: string;
  readonly note: string;
  readonly request: string;
  readonly quoted: readonly string[];
}
const SAMPLES = JSON.parse(await readText("contracts/fixtures/thread-context/samples.json")) as Sample[];
const material = (request: string, quoted: readonly string[]) => JSON.stringify({ v: 1, request, quoted });
const accepted = (text: string) => isInputContent(new TextEncoder().encode(text));
const linesOf = (sample: Sample) => sample.quoted.flatMap((piece) => piece.split("\n"));

test("현관 기록의 표본: 감독의 원문 검사를 지나고, 본체 입력란에 친 줄을 풀면 줄바꿈까지 같은 글이다", () => {
  expect(SAMPLES.length).toBeGreaterThan(0);
  for (const { name, request, quoted } of SAMPLES) {
    expect(accepted(material(request, quoted)), name).toBe(true);
    const typed = JSON.parse(new TextDecoder().decode(sendRequest(material(request, quoted), null))).params.text as string;
    expect(typed, name).not.toContain("\n");
    expect(JSON.parse(typed), name).toEqual({ v: 1, request, quoted });
  }
});

test("현관 기록의 표본: 본체 지시가 이름을 대는 머리와 줄이 표본에 글자 그대로 있고, 기록은 관리자의 인용보다 앞에 있다", () => {
  const lines = SAMPLES.flatMap(linesOf);
  const { mark, unconfirmed, ...notices } = THREAD_RECORD;
  for (const notice of Object.values(notices)) {
    expect(BODY_INSTRUCTION, notice).toContain(notice);
    expect(lines, notice).toContain(notice);
  }
  expect(BODY_INSTRUCTION).toContain(mark);
  expect(BODY_INSTRUCTION).toContain(unconfirmed);
  expect(lines).toContain(`올리브: ${unconfirmed}`);
  // 자른 글의 표시는 진단 결과의 표시와 같은 글자라, 지시가 뜻을 한 번만 설명한다.
  expect(lines.some((line) => line.endsWith(RESULT_MARKS.cut))).toBe(true);
  for (const { name, quoted } of SAMPLES) {
    const records = quoted.map((piece) => piece.startsWith(mark));
    expect(records[0], name).toBe(true);
    expect(records, name).toEqual([...records].sort((a, b) => Number(b) - Number(a)));
  }
});

test("현관 기록의 표본: 머리와 괄호 표시가 계약 문서의 '현관 기록'에 글자 그대로 있다", async () => {
  const section = (await readText("src/contract/v2.md")).split("**현관 기록.**")[1]!.split("표본은 `contracts/fixtures/thread-context/")[0]!;
  // 표본의 글에는 표시가 아닌 괄호를 쓰지 않는다. 관리자의 인용은 기록이 아니라 보지 않는다.
  const records = SAMPLES.flatMap(({ quoted }) => quoted.filter((piece) => piece.startsWith(THREAD_RECORD.mark)));
  const marks = new Set(records.flatMap((piece) => piece.match(/\([^()\n]+\)|…?\[[^[\]\n]+\]/g) ?? []));
  expect(marks.size).toBeGreaterThan(0);
  for (const mark of marks) expect(section, mark).toContain(mark);
});

test("현관 기록도 입력 자료의 두 상한에 든다: 기록까지 세어 상한이면 받고, 하나라도 넘으면 받지 않는다", () => {
  const { request, quoted } = SAMPLES.find(({ name }) => name === "alert_and_messages")!;
  const lines = (count: number) => [...quoted, ...Array.from({ length: count - quoted.length }, () => "")];
  expect(accepted(material(request, lines(SOURCE_QUOTED_MAX)))).toBe(true);
  expect(accepted(material(request, lines(SOURCE_QUOTED_MAX + 1)))).toBe(false);
  const room = SOURCE_MAX_BYTES - new TextEncoder().encode(material(request, quoted)).length;
  expect(accepted(material(request + "a".repeat(room), quoted))).toBe(true);
  expect(accepted(material(request + "a".repeat(room + 1), quoted))).toBe(false);
});
