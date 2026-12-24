// 결과 본문을 본체에 내주기 전의 검사와 자르기(result-release.ts). 심는 비밀은 모두 지어낸 값이다(test/secret-scan/plants.ts).
import { expect, test } from "bun:test";
import { limits, type Result } from "../../../src/contract/v1/index.ts";
import { releaseResult } from "../../../src/supervisor/scheduler/result-release.ts";
import { resultBody } from "../../../src/supervisor/scheduler/result-store.ts";
import * as plants from "../../secret-scan/plants.ts";

const NOTICE = "비밀로 보이는 글이 있어 내주지 않음";
const CUT = "…[뒤가 잘림]";
const BASE: Result = {
  role: "diagnosis",
  outcome: "completed",
  summary: "이미지 태그가 잘못돼 기동에 실패한다",
  items: [{ kind: "finding", text: "이미지를 받지 못했다는 사건이 세 번 있다" }],
  refs: [{ kind: "path", ref: "apps/sample/deployment.yaml", digest: null }],
};
const released = (over: Partial<Result>) => {
  const answer = releaseResult(resultBody({ ...BASE, ...over }));
  if (answer.status !== "ok") throw new Error(answer.status);
  return answer.result;
};
const finding = (text: string) => ({ kind: "finding" as const, text });
const chars = (text: string) => [...text].length;
const WITHHELD: Result = { role: "diagnosis", outcome: "completed", summary: NOTICE, items: [], refs: [] };

test("비밀이 없는 결과는 한 글자도 바꾸지 않는다", () => {
  expect(released({})).toEqual(BASE);
  const digest = "a".repeat(64);
  expect(released({ refs: [{ kind: "artifact", ref: "report", digest }] }).refs).toEqual([{ kind: "artifact", ref: "report", digest }]);
});

test("자격 꼴은 요약·항목·참조 어디에 있어도 그 자리만 가린다", () => {
  const secret = plants.GITHUB_TOKEN;
  const got = released({
    summary: `인증 ${secret} 실패`,
    items: [finding(`DB_PASSWORD=${plants.plain("db")} 로 붙음`)],
    refs: [{ kind: "path", ref: `https://app:${plants.plain("url")}@db/x`, digest: null }],
  });
  expect(got.summary).toBe("인증 [masked:credential] 실패");
  expect(got.items).toEqual([finding("DB_PASSWORD=[masked:assignment] 로 붙음")]);
  expect(got.refs).toEqual([{ kind: "path", ref: "https://[masked:credential]@db/x", digest: null }]);
});

test("가릴 자리를 짚지 못하면 결과 전체를 내주지 않고 그 사실만 알린다", () => {
  const [a, b, c] = [plants.GITHUB_TOKEN.slice(0, 12), plants.GITHUB_TOKEN.slice(12, 24), plants.GITHUB_TOKEN.slice(24)];
  // 한 칸 안의 조각.
  expect(released({ summary: `${a} ${b} ${c}` })).toEqual(WITHHELD);
  // 칸을 넘는 조각: 칸마다 보면 어느 칸도 비밀 꼴이 아니다.
  expect(released({ summary: `키는 ${a}`, items: [finding(b), finding(c)] })).toEqual(WITHHELD);
  expect(released({ items: [finding("password="), finding(plants.plain("x"))] })).toEqual(WITHHELD);
});

test("가린 글이 칸의 상한을 넘으면 앞부분과 잘림 표시만 남고, 자르는 자리에 걸친 비밀의 조각이 없다", () => {
  const max = limits.RESULT_SUMMARY_MAX_CHARS;
  const secret = plants.GITHUB_TOKEN;
  // 앞의 채움을 한 글자씩 늘려, 비밀의 자리가 자르는 자리의 앞, 걸친 곳, 뒤를 차례로 지나게 한다.
  const places = new Set<string>();
  for (let pad = 0; pad < 60; pad++) {
    const got = released({ summary: `${"pwd=a ".repeat(82)}${"가".repeat(pad)} ${secret} ${"나".repeat(600)}` }).summary;
    expect({ pad, size: chars(got), cut: got.endsWith(CUT), leak: got.includes(secret.slice(0, 6)) }).toEqual({ pad, size: max, cut: true, leak: false });
    const before = got.slice(0, -CUT.length);
    places.add(before.includes("[masked:credential]") ? "앞" : before.includes("[masked:c") ? "걸침" : "뒤");
  }
  expect([...places]).toEqual(["앞", "걸침", "뒤"]);
  const item = released({ items: [finding("pwd=a ".repeat(80))] }).items[0]?.text as string;
  expect({ size: chars(item), cut: item.endsWith(CUT) }).toEqual({ size: limits.RESULT_ITEM_MAX_CHARS, cut: true });
});

test("상한에 꼭 맞는 글은 자르지 않고, 글자 하나가 두 단위인 글도 글자 사이에서만 자른다", () => {
  const exact = "가".repeat(limits.RESULT_SUMMARY_MAX_CHARS);
  expect(released({ summary: exact }).summary).toBe(exact);
  const wide = released({ summary: `${"pwd=a ".repeat(80)}${"😀".repeat(1_500)}` }).summary;
  expect({ whole: wide.isWellFormed(), size: chars(wide), cut: wide.endsWith(CUT) }).toEqual({ whole: true, size: limits.RESULT_SUMMARY_MAX_CHARS, cut: true });
});

test("가린 결과 전체가 결과의 바이트 상한을 넘으면 뒤(참조, 항목)부터 빼고 요약에 잘림을 적는다", () => {
  const items = Array.from({ length: 20 }, (_, i) => finding(`${i} ${"pwd=a ".repeat(18)}${"가".repeat(120)}`));
  const refs = Array.from({ length: 12 }, (_, i) => ({ kind: "path" as const, ref: `${i}/`.padEnd(256, "p"), digest: null }));
  const input = { ...BASE, items, refs };
  expect(resultBody(input).length).toBeLessThanOrEqual(limits.RESULT_MAX_BYTES);
  const got = released(input);
  expect(resultBody(got).length).toBeLessThanOrEqual(limits.RESULT_MAX_BYTES);
  expect(got.summary).toBe(`${BASE.summary}${CUT}`);
  expect(got.items).toHaveLength(20);
  expect(got.refs.length).toBeLessThan(12);
  expect(got.refs).toEqual(refs.slice(0, got.refs.length));
});

test("가려서 길어진 참조는 자르지 않고 뺀다: 앞부분만 남은 참조는 다른 곳을 가리킨다", () => {
  const long = `https://a:b@${"h".repeat(240)}`;
  const got = released({ refs: [{ kind: "path", ref: long, digest: null }, BASE.refs[0] as Result["refs"][number]] });
  expect(got.refs).toEqual(BASE.refs);
  expect(got.summary).toBe(`${BASE.summary}${CUT}`);
});

test("검사가 던지면 내주지 않고, 결과 꼴이 아닌 본문은 깨진 것이다. 어느 쪽도 원문을 싣지 않는다", () => {
  const body = resultBody({ ...BASE, summary: plants.GITHUB_TOKEN });
  const failing = releaseResult(body, () => {
    throw new Error(plants.GITHUB_TOKEN);
  });
  expect(failing).toEqual({ status: "unknown" });
  for (const text of ["", "{", "null", JSON.stringify({ ...BASE, note: "x" }), JSON.stringify({ ...BASE, summary: "가".repeat(2_001) })]) {
    expect(releaseResult(new TextEncoder().encode(text)), text.slice(0, 20)).toEqual({ status: "corrupt" });
  }
  expect(releaseResult(Uint8Array.of(0xff, 0xfe))).toEqual({ status: "corrupt" });
});
