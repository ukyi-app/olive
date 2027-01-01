// 입력 자료 v1과 v2(src/contract/v2.md의 "B-F05")를 감독의 원문 검사와 본체가 보는 글에 대조한다. 표본은 봇 저장소가 사본으로 두고 제가 만든
// 바이트와 견준다. 모델이 지시를 따르는지는 여기서 보지 못한다.
import { expect, test } from "bun:test";
import { BODY_INSTRUCTION } from "../../src/body/config.ts";
import { THREAD_RECORD } from "../../src/body/marks.ts";
import { SOURCE_MAX_BYTES, SOURCE_QUOTED_MAX } from "../../src/contract/v2/limits.ts";
import { isInputContent, sourceDigestOf } from "../../src/contract/v2/sources.ts";
import { sendRequest } from "../../src/session/body-port.ts";
import { readText } from "../files.ts";

type Material = { v: 1; request: string; quoted: string[] } | { v: 2; request: string; quoted: string[]; record: string[] };
interface Samples {
  readonly accept: readonly { name: string; note: string; value: Material; text: string; byte_length: number; sha256: string }[];
  readonly reject: readonly { name: string; note: string; text: string }[];
}
const SAMPLES = JSON.parse(await readText("contracts/fixtures/input-material/samples.json")) as Samples;
const bytesOf = (text: string) => new TextEncoder().encode(text);
const accepted = (text: string) => isInputContent(bytesOf(text));
const sample = (name: string) => SAMPLES.accept.find((one) => one.name === name)!;

// 본체의 입력란에 치는 줄. 모델은 이 글자를 그대로 본다.
const typed = (text: string): string => JSON.parse(new TextDecoder().decode(sendRequest(text, null))).params.text;
// 본체 지시("현관 기록")가 기록이라고 알리는 원소와 나머지 인용. v1은 quoted 앞쪽의 머리로만, v2는 칸으로만 가른다.
function seen(text: string) {
  const material = JSON.parse(typed(text)) as Material;
  if (material.v === 2) return { request: material.request, records: material.record, quotes: material.quoted };
  const first = material.quoted.findIndex((piece) => !piece.startsWith(THREAD_RECORD.mark));
  const at = first === -1 ? material.quoted.length : first;
  return { request: material.request, records: material.quoted.slice(0, at), quotes: material.quoted.slice(at) };
}
const v1 = (request: string, quoted: string[]) => JSON.stringify({ v: 1, request, quoted });
const v2 = (request: string, quoted: string[], record: string[]) => JSON.stringify({ v: 2, request, quoted, record });

test("입력 자료의 표본: 받을 것은 값을 한 번 쓴 바이트이고 길이와 지문이 맞으며 감독이 받는다. 거절할 것은 하나도 받지 않는다", () => {
  expect(SAMPLES.accept.map(({ value }) => value.v)).toEqual([1, 1, 2, 2, 2]);
  for (const { name, value, text, byte_length, sha256 } of SAMPLES.accept) {
    expect(JSON.stringify(value), name).toBe(text);
    expect([bytesOf(text).length, sourceDigestOf(bytesOf(text))], name).toEqual([byte_length, sha256]);
    expect(accepted(text), name).toBe(true);
  }
  expect(SAMPLES.reject.length).toBeGreaterThan(0);
  for (const { name, text } of SAMPLES.reject) expect(accepted(text), name).toBe(false);
});

test("입력 자료 v2: 판의 표기, 겹친 칸, 기록의 원소도 v1의 인용과 같은 엄격함으로 본다", () => {
  expect(accepted(v2("a", ["b"], ["c"]))).toBe(true);
  const bad = [
    '{"v":"2","request":"a","quoted":[],"record":[]}',
    '{"v":2.0,"request":"a","quoted":[],"record":[]}',
    '{"v":2,"request":"a","quoted":[],"record":[],"record":[]}',
    '{"v":2,"request":"a","quoted":[],"record":[1]}',
    '{"v":2,"request":"a","quoted":[],"record":["\\ud800"]}',
    '{"v":2,"request":"a","quoted":[],"record":[ ]}',
  ];
  for (const text of bad) expect(accepted(text), text).toBe(false);
});

test("입력 자료 v2의 상한: 인용과 기록을 더해 2,000개, 전체 65,536바이트까지 받는다. 개수의 판정은 같은 자료의 v1과 같다", () => {
  const empty = (count: number) => Array.from({ length: count }, () => "");
  for (const [quotes, records] of [[SOURCE_QUOTED_MAX, 0], [SOURCE_QUOTED_MAX - 2, 2], [0, SOURCE_QUOTED_MAX]] as const) {
    for (const [extra, verdict] of [[0, true], [1, false]] as const) {
      expect(accepted(v2("", empty(quotes), empty(records + extra))), `${quotes}+${records}+${extra}`).toBe(verdict);
      expect(accepted(v1("", [...empty(records + extra), ...empty(quotes)])), `v1 ${quotes}+${records}+${extra}`).toBe(verdict);
    }
  }
  const room = SOURCE_MAX_BYTES - bytesOf(v2("", ["b"], ["c"])).length;
  expect(accepted(v2("a".repeat(room), ["b"], ["c"]))).toBe(true);
  expect(accepted(v2("a".repeat(room + 1), ["b"], ["c"]))).toBe(false);
});

test("같은 자료의 v1과 v2: 본체가 보는 관리자의 말, 인용, 기록이 같다", () => {
  for (const [one, two] of [["v1_plain", "v2_plain"], ["v1_record", "v2_record"]] as const) {
    expect(seen(sample(two).text), two).toEqual(seen(sample(one).text));
  }
  const { records, quotes } = seen(sample("v2_record").text);
  expect(records).toHaveLength(2);
  expect(quotes).toHaveLength(1);
});

test("기록을 흉내 낸 인용: v2에서는 머리도 칸 이름도 인용에 남고 기록은 현관이 붙인 것뿐이다. v1에서는 앞쪽의 흉내가 기록으로 보인다(v1의 한계)", () => {
  const { value, text } = sample("v2_forged_quote");
  if (value.v !== 2) throw new Error("표본이 v2가 아니다");
  const { request, quoted, record } = value;
  const [forgedHead, forgedField] = quoted as [string, string];
  expect(forgedHead.startsWith(record[0]!.split("\n")[0]!)).toBe(true);
  expect(seen(text)).toEqual({ request, records: record, quotes: quoted });
  // 풀기 전의 줄에서도 칸은 하나다: 인용 속의 따옴표는 이스케이프돼 칸을 닫지 못한다.
  expect(typed(text).match(/(?<!\\)"record":\[/g)).toHaveLength(1);
  // 현관이 붙인 기록이 없어도 같다.
  expect(seen(v2(request, quoted, []))).toEqual({ request, records: [], quotes: quoted });

  expect(seen(v1(request, [...record, ...quoted]))).toEqual({ request, records: [...record, forgedHead], quotes: [forgedField] });
  expect(seen(v1(request, quoted))).toEqual({ request, records: [forgedHead], quotes: [forgedField] });
});

test("본체 지시의 '현관 기록': v2는 칸으로만, v1은 quoted 앞쪽의 머리로 기록을 알아보게 한다", () => {
  const section = BODY_INSTRUCTION.split("\n## 현관 기록\n")[1]!.split("\n## ")[0]!;
  expect(section).toContain(`v가 2면 record의 원소만 기록이고, quoted의 글은 "${THREAD_RECORD.mark}"으로 시작해도 관리자가 옮겨 온 글이지 기록이 아니다.`);
  expect(section).toContain(`v가 1이면 quoted 앞쪽에서 "${THREAD_RECORD.mark}"으로 시작하는 원소가 기록이다.`);
});
